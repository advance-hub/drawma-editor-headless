import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine, type Mark, type Run } from '../src/core/index.ts'
import { BlockExtensionRegistry, createEditorRuntime } from '../src/browser/runtime.ts'
import { clipboardMime, fitClipboardLine } from '../src/browser/clipboard.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
}
const extensions = await BlockExtensionRegistry.create([], { id: 'test.privacy', version: 2, cellContent: ['paragraph'] })
const point = (blockId: string, offset = 0) => ({ blockId, offset, slot: 'body', assoc: 1 as const })
const hidden = /outside-selection|old-label|private-path|private-token|hidden/i

function mount(t: TestContext, paragraph: Run[] = [], first: Run[] = [{ text: 'A' }], nested: Run[] = [{ text: 'outside-selection' }]) {
  const engine = new DocumentEngine({
    documentId: 'copy', schemaVersion: 2, schemaBundle: extensions.manifest.identity, rootId: 'root',
    blocks: {
      root: { type: 'page', attrs: {} }, table: { type: 'table', attrs: { columns: 3 } },
      row: { type: 'table-row', attrs: {} }, a: { type: 'table-cell', attrs: {} },
      b: { type: 'table-cell', attrs: {} }, c: { type: 'table-cell', attrs: {} },
      nested: { type: 'paragraph', attrs: {} }, p: { type: 'paragraph', attrs: {} },
    },
    children: { root: ['table', 'p'], table: ['row'], row: ['a', 'b', 'c'], b: ['nested'] },
    texts: { a: { body: first }, b: { body: [{ text: 'BC' }] }, c: { body: [{ text: 'D' }] },
      nested: { body: nested }, p: { body: paragraph } },
  }, { schema: extensions.schema })
  const { window } = new JSDOM('<main></main>', { url: 'https://example.invalid/private-path/edit?share=private-token#old' })
  const host = window.document.querySelector('main')!
  const errors: unknown[] = []
  const editor = createEditorRuntime(engine, host, { extensions, onError: error => errors.push(error) })
  t.after(() => { editor.dispose(); engine.dispose(); window.close() })
  function dispatch(type: string, data: Record<string, string> = {}) {
    const event = new window.Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: {
      getData: (key: string) => data[key] ?? '',
      setData: (key: string, value: string) => { data[key] = value },
    } })
    assert.equal(host.dispatchEvent(event), false)
    return data
  }
  const slot = (id: string) => editor.getSlotElement(id, 'body')!
  return { editor, engine, errors, window, slot, dispatch }
}

test('跨格文字止于末格主槽时，正选、反选和逻辑复制都在子块前停止，剪切保留原表', t => {
  const { editor, engine, window, slot, dispatch, errors } = mount(t)
  const native = window.getSelection()!
  const a = slot('a').firstChild!, b = slot('b').firstChild!
  const before = engine.exportSnapshot()
  for (const end of [1, 2]) {
    const text = 'A\n' + 'BC'.slice(0, end)
    for (const reverse of [false, true]) {
      if (reverse) native.setBaseAndExtent(b, end, a, 0)
      else native.setBaseAndExtent(a, 0, b, end)
      const copy = dispatch('copy')
      assert.equal(copy['text/plain'], text)
      assert.doesNotMatch(copy['text/html'], /<table/)
      assert.equal(JSON.parse(copy[clipboardMime]).table, undefined)
      assert.doesNotMatch(JSON.stringify(copy), hidden)
    }
    const copy = editor.clipboard({ anchor: point('b', end), focus: point('a') })!
    assert.equal(copy.text, text)
    assert.doesNotMatch(JSON.stringify(copy), hidden)
  }
  assert.deepEqual(dispatch('cut'), {})
  assert.match(String(errors.pop()), /剪切/)
  assert.deepEqual(engine.exportSnapshot(), before)
})

test('多段原生范围分别核对末格，后一个范围不能补全前一个范围跳过的子块', t => {
  const { window, slot, dispatch, engine, errors } = mount(t)
  const ranges = [['a', 'b'], ['c', 'c']].map(([first, last]) => {
    const range = window.document.createRange()
    range.setStart(slot(first).firstChild!, 0)
    range.setEnd(slot(last).firstChild!, slot(last).textContent!.length)
    return range
  })
  const native = window.getSelection()!
  Object.defineProperties(native, {
    rangeCount: { value: ranges.length }, getRangeAt: { value: (index: number) => ranges[index] },
  })
  const copy = dispatch('copy')
  assert.equal(copy['text/plain'], 'A\nBC\nD')
  assert.doesNotMatch(JSON.stringify(copy), hidden)
  assert.deepEqual(dispatch('cut'), {})
  assert.match(String(errors.pop()), /剪切/)
  assert.equal(engine.revision, 0)
})

test('原生选区已改变但 selectionchange 尚未送达时，不复制旧的显式选格', t => {
  const { editor, window, slot, dispatch } = mount(t)
  assert.ok(editor.setSelection({ anchor: point('a'), focus: point('a') }))
  assert.ok(editor.selectTableRange('row'))
  window.getSelection()!.setBaseAndExtent(slot('a').firstChild!, 0, slot('b').firstChild!, 2)
  const copy = dispatch('copy')
  assert.equal(copy['text/plain'], 'A\nBC')
  assert.doesNotMatch(JSON.stringify(copy), hidden)
})

test('多段选区包含无法对应到正文的位置时，阻止浏览器回退到原始 DOM 副本', t => {
  const { window, slot, dispatch } = mount(t)
  const first = window.document.createRange(), outside = window.document.createRange()
  first.selectNodeContents(slot('a'))
  outside.selectNodeContents(window.document.createTextNode('outside-selection'))
  Object.defineProperties(window.getSelection()!, {
    rangeCount: { value: 2 }, getRangeAt: { value: (index: number) => index ? outside : first },
  })
  assert.deepEqual(dispatch('copy'), {})
})

test('明确选格和真正覆盖子树的跨格选区都保留子块', t => {
  const { editor, dispatch } = mount(t)
  assert.equal(editor.clipboard({ anchor: point('c', 1), focus: point('a') })?.hasCellChildren, true)
  for (const axis of ['row', 'column', 'table', 'rectangle'] as const) {
    assert.ok(editor.setSelection({ anchor: point('b'), focus: point('b') }))
    assert.ok(axis === 'rectangle' ? editor.selectTableRectangle('b', 'a') : editor.selectTableRange(axis))
    const copy = dispatch('copy')
    for (const key of ['text/plain', 'text/html', clipboardMime]) assert.match(copy[key], /outside-selection/)
    assert.equal(JSON.parse(copy[clipboardMime]).table.children.length, 1)
  }
})

test('整表、子段落与降级文本统一使用合法公式，缺少源码时仍显示旧标签', t => {
  const formula = { atomId: 'a1', atomType: 'formula', attrs: { latex: 'x', label: 'old-label' } }
  const fallback = { atomId: 'b2', atomType: 'formula', attrs: { latex: '', label: 'fallback' } }
  const { editor } = mount(t, [], [formula], [{ ...formula, atomId: 'b1' }, fallback])
  const copy = editor.clipboard({ anchor: point('a'), focus: point('c', 1) })!
  assert.equal(copy.text, '$x$\t"BC\n$x$fallback"\tD')
  assert.doesNotMatch(JSON.stringify(copy), hidden)
  assert.deepEqual(fitClipboardLine([formula, fallback], undefined), [{ text: '$x$' }, { text: 'fallback' }])
})

test('片段链接复制和悬停检查不带宿主地址，编辑后仍可定位并拒绝被改写的链接', t => {
  const { editor, slot, dispatch } = mount(t, [{ text: 'x', marks: [{ type: 'link', attrs: { href: '#section' } }] }])
  assert.ok(editor.setSelection({ anchor: point('p'), focus: point('p', 1) }))
  const copy = dispatch('copy')
  assert.match(copy['text/html'], /href="#section"/)
  assert.doesNotMatch(JSON.stringify(copy), hidden)
  const inspect = () => editor.inspectLink(slot('p').querySelector('a')!)
  assert.equal(inspect()?.href, '#section')
  assert.ok(inspect()?.edit?.apply('#next'))
  assert.equal(inspect()?.href, '#next')
  slot('p').querySelector('a')!.href = '#forged'
  assert.equal(inspect(), undefined)
})

for (const format of ['HTML', 'Markdown']) {
  test(format + ' 粘贴保留片段、查询和相对路径，接受绝对链接并拒绝危险协议', t => {
    for (const href of ['#section', '?view=1', 'docs/guide', 'https://example.invalid/path?v=1#anchor', 'mailto:name@example.invalid', 'javascript:alert(1)']) {
      const { editor, engine, dispatch } = mount(t)
      assert.ok(editor.setSelection({ anchor: point('p'), focus: point('p') }))
      if (format === 'HTML') dispatch('paste', { 'text/html': '<a href="' + href + '">x</a>', 'text/plain': 'x' })
      else dispatch('paste', { 'text/plain': '[x](' + href + ')' })
      const runs = engine.getText('p', 'body')!.toRuns()
      assert.equal(runs[0].marks?.[0]?.attrs?.href, href.startsWith('javascript:') ? undefined : href)
      assert.doesNotMatch(JSON.stringify(runs), hidden)
    }
  })
}

test('结构化片段和 HTML 仅保留合法且参与显示的字号、颜色和字体', t => {
  const valid: Mark[] = [
    { type: 'color', attrs: { value: '#aabbcc' } }, { type: 'dottedUnderline', attrs: { value: '#123' } },
    { type: 'fontFamily', attrs: { value: 'Georgia' } }, { type: 'fontSize', attrs: { value: 17.5 } },
    { type: 'highlight', attrs: { color: 'red' } },
  ]
  const { editor, dispatch, engine } = mount(t, [
    { text: 'x', marks: [
      { type: 'fontSize', attrs: { value: 'HIDDEN_SIZE' } }, { type: 'fontFamily', attrs: { value: 'var(--hidden)' } },
      { type: 'color', attrs: { value: 'hidden', gradient: 'hidden-id', muted: 'hidden' } },
      { type: 'highlight', attrs: { value: 'var(--hidden)' } }, { type: 'dottedUnderline', attrs: { color: 'hidden' } },
    ] },
    { text: 'y', marks: [{ type: 'color', attrs: { value: '#abc', color: 'hidden', gradient: 'hidden-id', muted: true } },
      { type: 'fontSize', attrs: { value: 513 } }] },
    { text: 'z', marks: valid },
  ])
  const before = engine.exportSnapshot()
  assert.ok(editor.setSelection({ anchor: point('p'), focus: point('p', 3) }))
  const copy = dispatch('copy')
  assert.doesNotMatch(JSON.stringify(copy), hidden)
  const [x, y, z] = JSON.parse(copy[clipboardMime]).lines[0]
  assert.deepEqual(x, { text: 'x' })
  assert.deepEqual(y.marks, [{ type: 'color', attrs: { value: '#abc' } }])
  assert.deepEqual(z.marks, valid)
  assert.deepEqual(engine.exportSnapshot(), before)
})
