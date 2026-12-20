import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine } from '../src/core/index.ts'
import { BlockExtensionRegistry } from '../src/browser/runtime.ts'
import { copyChildren } from '../src/browser/clipboard-children.ts'
import { ClipboardSession, encodeClipboard } from '../src/browser/clipboard-session.ts'
import { selectTableLine } from '../src/browser/table-copy.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new () => { window: Window & typeof globalThis }
}
const extensions = await BlockExtensionRegistry.create([], {
  id: 'test.clipboard', version: 2, cellContent: ['paragraph', 'code'],
})

function fixture(t: TestContext, background = 'secretmarker') {
  const { window } = new JSDOM()
  const engine = new DocumentEngine({
    documentId: 'copy', schemaVersion: 2, schemaBundle: extensions.manifest.identity, rootId: 'root',
    blocks: {
      root: { type: 'page', attrs: {} }, table: { type: 'table', attrs: { columns: 2 } },
      row: { type: 'table-row', attrs: {} }, a: { type: 'table-cell', attrs: { background } },
      b: { type: 'table-cell', attrs: { background: 'tomato', verticalAlign: 'middle' } },
      p: { type: 'paragraph', attrs: { indent: 'secretindent', blockUnderline: 'secretunderline', align: 'center' } },
      code: { type: 'code', attrs: { language: 'secret info', collapsed: 'secretcollapsed', codeTheme: 'secrettheme' } },
    },
    children: { root: ['table'], table: ['row'], row: ['a', 'b'], b: ['p', 'code'] },
    texts: { a: { body: [{ text: 'A' }] }, b: { body: [{ text: 'B' }] },
      p: { body: [{ text: 'C' }] }, code: { body: [{ text: 'D' }] } },
  }, { schema: extensions.schema })
  t.after(() => { engine.dispose(); window.close() })
  const session = new ClipboardSession()
  const document = window.document
  const row = selectTableLine(engine, 'a', 'row')!.copy(document, 'copy', { session })!
  return { engine, document, session, row }
}

test('整行复制仅交换单元格子段落与代码块的生效属性，同实例可还原原文', t => {
  const { row, session } = fixture(t, '#fff')
  assert.equal(row.text, 'A\t"B\nC\nD"')
  assert.doesNotMatch(row.text + row.html + row.fragment, /secret/)
  const [, children] = JSON.parse(row.fragment).table.children[0]
  assert.deepEqual(children[0].attrs, { align: 'center' })
  assert.deepEqual(children[1].attrs, {})
  assert.match(session.read(row.fragment), /secretindent/)
  assert.equal(new ClipboardSession().read(row.fragment), row.fragment)
  assert.equal(session.read(row.fragment + ' '), row.fragment + ' ')
})

test('整行复制按浏览器可识别的颜色生成 HTML 和结构化格式', t => {
  const { row } = fixture(t)
  assert.doesNotMatch(row.text + row.html + row.fragment, /secretmarker/)
  assert.match(row.html, /background-color: tomato/)
  assert.deepEqual(JSON.parse(row.fragment).table.formats, [[1, { background: 'tomato', verticalAlign: 'middle' }]])
})

test('独立整表复制与选行使用同一套单元格和子块属性规则', t => {
  const { engine, document, session } = fixture(t)
  const host = document.createElement('div')
  const plain: string[] = []
  const nodes = copyChildren(engine, ['table'], host, undefined, plain)
  const fragment = encodeClipboard(nodes, session, document)
  assert.doesNotMatch(plain.join('') + host.innerHTML + fragment, /secret/)
  assert.deepEqual(JSON.parse(fragment)[3].attrs, { background: 'tomato', verticalAlign: 'middle' })
  assert.match(session.read(fragment), /secretmarker/)
})

test('完整的代码和段落保留有效样式，复制代码前缀时排除整块说明', t => {
  const { engine, document, session } = fixture(t, 'rgb(1, 2, 3)')
  const settings = { language: 'ts', indent: 3, codeTheme: 'night', caption: '示例', collapsed: true }
  engine.execute([
    { kind: 'block.setAttrs', id: 'code', patch: { set: settings } },
    { kind: 'block.setAttrs', id: 'p', patch: { set: { indent: 99, blockUnderline: true } } },
  ])
  const textStyles = { readCodeTheme: (value: unknown) => value === 'night' ? value : undefined }
  const row = selectTableLine(engine, 'a', 'row')!.copy(document, 'copy', { textStyles, session })!
  const { formats, children } = JSON.parse(row.fragment).table
  assert.deepEqual(formats[0], [0, { background: 'rgb(1, 2, 3)' }])
  assert.deepEqual(children[0][1][0].attrs, { indent: 10, blockUnderline: true, align: 'center' })
  assert.deepEqual(children[0][1][1].attrs, settings)
  assert.match(row.html, /data-drawma-code-theme="night"/)
  const host = document.createElement('div')
  const nodes = copyChildren(engine, ['code'], host, undefined, [], { textStyles }, undefined,
    { blockId: 'code', slot: 'body', offset: 0, assoc: 1 })
  const fragment = encodeClipboard(nodes, session, document, textStyles)
  assert.deepEqual(JSON.parse(fragment)[0].attrs, { language: 'ts', indent: 3 })
  assert.doesNotMatch(host.innerHTML + fragment, /示例|night|collapsed/)
})

test('整块复制按标题、引用、列表与任务各自生效的字段重建属性', t => {
  const { document } = fixture(t)
  const engine = new DocumentEngine({
    documentId: 'blocks', schemaVersion: 1, rootId: 'page',
    blocks: {
      page: { type: 'page', attrs: {} },
      heading: { type: 'heading', attrs: { level: 3, indent: 2, blockUnderline: true } },
      quote: { type: 'quote', attrs: { align: 'right', blockUnderline: true } },
      list: { type: 'list', attrs: { ordered: true, start: 4, numberingStyle: 'chinese', task: 'secret' } },
      item: { type: 'list-item', attrs: { blockUnderline: true, align: 'secret', taskChecked: 'secret', indent: 3 } },
      tasks: { type: 'list', attrs: { task: true, start: 123, numberingStyle: 'secret' } },
      task: { type: 'list-item', attrs: { taskChecked: false, align: 'center' } },
    },
    children: { page: ['heading', 'quote', 'list', 'tasks'], list: ['item'], tasks: ['task'] },
    texts: {},
  })
  t.after(() => engine.dispose())
  const host = document.createElement('div')
  const nodes = copyChildren(engine, 'page', host, undefined, [])
  const fragment = encodeClipboard(nodes, undefined, document)
  assert.doesNotMatch(fragment + host.innerHTML, /secret/)
  assert.deepEqual(JSON.parse(fragment).map(({ attrs }: { attrs: unknown }) => attrs), [
    { level: 3, indent: 2 }, { align: 'right' },
    { ordered: true, start: 4, numberingStyle: 'chinese' }, { blockUnderline: true },
    { task: true }, { taskChecked: false, align: 'center' },
  ])
})
