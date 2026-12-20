import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine } from '../src/core/index.ts'
import { createEditorRuntime, BlockExtensionRegistry, type BrowserRuntimeOptions } from '../src/browser/runtime.ts'
import { clipboardMime } from '../src/browser/clipboard.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}
const extensions = await BlockExtensionRegistry.create([{
  schema: { type: 'note' }, contractVersion: 1, validatorDigest: 'a'.repeat(64),
  renderer({ host }) {
    host.textContent = 'only-in-the-editor'
    return { dispose() {} }
  },
}], { id: 'test.copy', version: 2, cellContent: ['note', 'paragraph'], listItemContent: ['note'] })

const point = (blockId: string, offset = 0) => ({ blockId, offset, slot: 'body', assoc: 1 as const })
const cells = { anchor: point('a'), focus: point('b', 1) }
const items = { anchor: point('first'), focus: point('next', 1) }

function fixture(t: TestContext) {
  const note = { type: 'note', attrs: { label: 'not-for-export', url: 'secret-url' } }
  const engine = new DocumentEngine({
    documentId: 'copy', schemaVersion: 2, schemaBundle: extensions.manifest.identity, rootId: 'root',
    blocks: {
      root: { type: 'page', attrs: {} }, table: { type: 'table', attrs: { columns: 2 } },
      row: { type: 'table-row', attrs: {} }, a: { type: 'table-cell', attrs: {} }, b: { type: 'table-cell', attrs: {} },
      p: { type: 'paragraph', attrs: {} }, inCell: note, inList: note,
      tail: { type: 'paragraph', attrs: {} },
      list: { type: 'list', attrs: { ordered: true } },
      first: { type: 'list-item', attrs: {} }, next: { type: 'list-item', attrs: {} },
    },
    children: { root: ['table', 'list', 'tail'], table: ['row'], row: ['a', 'b'], a: ['p', 'inCell'],
      list: ['first', 'next'], first: ['inList'] },
    texts: { p: { body: [{ text: '子段落' }] }, b: { body: [{ text: '乙' }] },
      first: { body: [{ text: '一' }] }, next: { body: [{ text: '二' }] } },
  }, { schema: extensions.schema })
  const cleanup: Array<() => void> = []
  t.after(() => {
    for (const dispose of cleanup) dispose()
    engine.dispose()
  })
  function mount(options: BrowserRuntimeOptions = {}) {
    const { window } = new JSDOM('<main></main>')
    const host = window.document.querySelector('main')!
    const editor = createEditorRuntime(engine, host, { extensions, ...options })
    cleanup.push(() => { editor.dispose(); window.close() })
    return { editor, host, window }
  }
  return { engine, mount }
}

test('同一文档在不同实例的选格、跨格和混排列表复制互不影响', t => {
  const { mount } = fixture(t)
  const base = mount().editor
  const custom = mount({
    clipboardBlock({ document, block, leaf, standalone }) {
      if (block.type !== 'note') return
      assert.equal(leaf, true)
      assert.equal(standalone, false)
      const element = document.createElement('strong')
      element.textContent = '注释'
      return { element, text: element.textContent }
    },
  }).editor
  custom.updateOptions({ readOnly: true })
  for (const range of [cells, items]) {
    const copy = custom.clipboard(range)!
    assert.match(copy.text, /注释/)
    assert.match(copy.html, /<strong>注释<\/strong>/)
    assert.match(copy.html, range === cells ? /<table>.*<p>.*子段落/ : /<ol\b/)
    const fallback = base.clipboard(range)!
    assert.match(fallback.text, /\[note\]/)
    assert.match(fallback.html, /\[note\]/)
    assert.doesNotMatch(copy.html + copy.text + fallback.html + fallback.text, /secret-url|not-for-export|only-in-the-editor/)
    assert.doesNotMatch(copy.fragment + fallback.fragment, /secret-url|not-for-export|only-in-the-editor/)
  }
  assert.ok(custom.setSelection({ anchor: point('a'), focus: point('a') }))
  assert.ok(custom.selectTableRange('row'))
  assert.match(custom.clipboard()!.text, /注释/)
})

for (const [type, range] of [['table', cells], ['list', items]] as const) {
  test(type + ' 的内部片段粘贴重建独立子树，保留未外发的属性', t => {
    const { engine, mount } = fixture(t)
    const { editor, host, window } = mount()
    const copy = editor.clipboard(range)!
    assert.ok(editor.setSelection({ anchor: point('tail'), focus: point('tail') }))
    const event = new window.Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: {
      getData: (key: string) => key === clipboardMime ? copy.fragment : '',
    } })
    assert.equal(host.dispatchEvent(event), false)
    const inserted = engine.getChildAt('root', 2)!
    assert.equal(engine.getBlock(inserted)?.type, type)
    const first = engine.getChildAt(inserted, 0)!
    const owner = type === 'table' ? engine.getChildAt(first, 0)! : first
    const note = engine.getChildren(owner).at(-1)!
    assert.notEqual(note, type === 'table' ? 'inCell' : 'inList')
    assert.equal(engine.getAttr(note, 'url'), 'secret-url')
  })
}

test('子块导出失败时拦截原生复制与剪切，保留选中的表格和列表', t => {
  const { mount, engine } = fixture(t)
  const errors: unknown[] = []
  const failure = new Error('export failed')
  const { editor, host, window } = mount({
    clipboardBlock() { throw failure },
    onError(error) { errors.push(error) },
  })
  const revision = engine.revision
  for (const range of [items, cells]) {
    assert.ok(editor.setSelection(range))
    if (range === cells) assert.ok(editor.selectTableRange('row'))
    for (const type of ['copy', 'cut']) {
      const event = new window.Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: { setData() { assert.fail('不得写入不完整的内容') } } })
      assert.equal(host.dispatchEvent(event), false)
      assert.equal(errors.shift(), failure)
      assert.equal(engine.revision, revision)
    }
  }
})
