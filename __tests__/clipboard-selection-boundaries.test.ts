import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine, DocumentSession } from '../src/index.ts'
import { createEditorRuntime } from '../src/browser/runtime.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}
const point = (blockId: string, offset: number) => ({ blockId, slot: 'body', offset, assoc: 1 as const })
const first = { anchor: point('a', 0), focus: point('a', 1) }

function mount(t: TestContext, row: boolean) {
  const { window } = new JSDOM('<main></main><aside>outside</aside>')
  const host = window.document.querySelector('main')!
  const engine = new DocumentEngine({
    schemaVersion: 1, documentId: 'boundaries', rootId: 'root',
    blocks: {
      root: { type: 'page', attrs: {} }, table: { type: 'table', attrs: { columns: 2 } },
      row: { type: 'table-row', attrs: {} }, a: { type: 'table-cell', attrs: {} }, b: { type: 'table-cell', attrs: {} },
    },
    children: { root: ['table'], table: ['row'], row: ['a', 'b'] },
    texts: { a: { body: [{ text: 'A' }] }, b: { body: [{ text: 'B' }] } },
  })
  const session = DocumentSession.local(engine)
  const editor = createEditorRuntime(session.reader, host, {
    execute: session.execute.bind(session), undo: () => session.undo(),
  })
  t.after(() => { editor.dispose(); session.dispose(); engine.dispose(); window.close() })
  assert.ok(editor.setSelection(first))
  if (row) assert.ok(editor.selectTableRange('row', true))
  const slot = editor.getSlotElement('b')!
  function dispatch(type: 'copy' | 'cut') {
    const data: Record<string, string> = {}
    const event = new window.Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: {
      getData: (key: string) => data[key] ?? '',
      setData: (key: string, value: string) => { data[key] = value },
    } })
    slot.dispatchEvent(event)
    assert.ok(event.defaultPrevented)
    return data
  }
  return { editor, engine, window, native: window.getSelection()!, b: slot.firstChild!, dispatch }
}

for (const row of [false, true]) {
  const saved = row ? '整行' : '文字'
  for (const type of ['copy', 'cut'] as const) {
    test(type + ' 遇到跨宿主选区时不使用旧' + saved + '，也不放行原生剪贴板', t => {
      const { editor, engine, window, native, b, dispatch } = mount(t, row)
      const outside = window.document.querySelector('aside')!.firstChild!
      const before = engine.exportSnapshot()
      for (const reverse of [false, true]) {
        if (reverse) native.setBaseAndExtent(outside, 3, b, 0)
        else native.setBaseAndExtent(b, 0, outside, 3)
        assert.deepEqual(dispatch(type), {})
        window.document.dispatchEvent(new window.Event('selectionchange'))
        assert.deepEqual(dispatch(type), {})
        assert.equal(editor.clipboard(), undefined)
        assert.equal(editor.clipboard(first)?.text, 'A')
        assert.deepEqual(engine.exportSnapshot(), before)
        assert.equal(engine.revision, 0)
      }
    })
  }

  test('原生范围已清空时仍能复制、剪切并撤销保存的' + saved, t => {
    const { editor, engine, native, dispatch } = mount(t, row)
    native.removeAllRanges()
    const before = engine.exportSnapshot()
    const expected = row ? 'A\tB' : 'A'
    assert.equal(dispatch('copy')['text/plain'], expected)
    assert.equal(dispatch('cut')['text/plain'], expected)
    assert.equal(engine.getText('a', 'body')!.length, 0)
    assert.equal(engine.getText('b', 'body')!.length, row ? 0 : 1)
    editor.applyHistory('undo')
    assert.deepEqual(engine.exportSnapshot(), before)
  })
}

test('宿主内无法映射的单段选区不能回退到旧文字', t => {
  const { editor, engine, window, native, b, dispatch } = mount(t, false)
  const unknown = window.document.createTextNode('unknown')
  window.document.querySelector('main')!.append(unknown)
  native.setBaseAndExtent(b, 0, unknown, 2)
  assert.deepEqual(dispatch('copy'), {})
  assert.deepEqual(dispatch('cut'), {})
  assert.equal(editor.clipboard(), undefined)
  assert.equal(engine.revision, 0)
})
