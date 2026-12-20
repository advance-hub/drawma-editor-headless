import assert from 'node:assert/strict'
import test from 'node:test'
import { DocumentEngine, DocumentSession } from '../src/index.ts'
import { fillTable } from '../src/browser/table-fill.ts'
import { documentFontOperations } from '../src/browser/formatting.ts'
import type { ClipboardTable } from '../src/browser/clipboard.ts'

test('基础表格一次填入普通矩形并撤销，拒绝跨格来源、超界和部分选区', t => {
  const engine = new DocumentEngine({
    documentId: 'grid', rootId: 'root', schemaVersion: 1,
    blocks: {
      root: { type: 'page', attrs: {} }, grid: { type: 'table', attrs: { columns: 2 } },
      row: { type: 'table-row', attrs: {} }, a: { type: 'table-cell', attrs: {} }, b: { type: 'table-cell', attrs: {} },
    },
    children: { root: ['grid'], grid: ['row'], row: ['a', 'b'] },
    texts: { a: { body: [{ text: '甲' }] }, b: { body: [{ text: '乙' }] } },
  })
  const session = DocumentSession.local(engine)
  t.after(() => { session.dispose(); engine.dispose() })
  const point = { blockId: 'a', slot: 'body', offset: 0, assoc: 1 as const }
  const fill = (data: ClipboardTable, ids?: Set<string>) => fillTable(engine, data, point, point,
    () => assert.fail('已有网格无需新建区块'), { width: 2, external: false, rectangle: ids && { ids } })
  const rows = [[[{ text: '一' }], [{ text: '二' }]]]
  const text = () => ['a', 'b'].map(id => engine.getText(id, 'body')!.plainText())
  assert.throws(() => fill({ rows: [[[{ text: '一' }], []]], spans: new Map([[0, { rowSpan: 1, colSpan: 2 }]]),
    covered: new Set([1]) }), /普通单元格/)
  assert.throws(() => fill({ rows: [...rows, ...rows] }), /普通单元格/)
  assert.throws(() => fill({ rows }, new Set(['a'])), /普通单元格/)
  assert.equal(engine.revision, 0)
  const edit = fill({ rows })!
  session.execute(edit.operations)
  assert.deepEqual(text(), ['一', '二'])
  session.undo()
  assert.deepEqual(text(), ['甲', '乙'])
})

test('全文换字超预算时区分拒绝和无需改写，预算足够则可以一次撤销', t => {
  const engine = new DocumentEngine({
    documentId: 'fonts', rootId: 'r', schemaVersion: 1,
    blocks: { r: { type: 'page', attrs: {} }, p: { type: 'paragraph', attrs: {} } },
    children: { r: ['p'] }, texts: { p: { body: [{ text: '甲', marks: [{ type: 'fontFamily', attrs: { value: 'Georgia' } }] }] } },
  })
  const session = DocumentSession.local(engine)
  t.after(() => { session.dispose(); engine.dispose() })
  const original = engine.getText('p', 'body')!.toRuns()
  assert.equal(documentFontOperations(engine, 'serif', 1), undefined)
  assert.equal(engine.revision, 0)
  session.execute(documentFontOperations(engine, 'serif', 2)!)
  assert.deepEqual(documentFontOperations(engine, 'serif', 1), [])
  assert.equal(engine.getAttr('r', 'documentFontFamily'), 'serif')
  assert.deepEqual(engine.getText('p', 'body')!.toRuns(), [{ text: '甲' }])
  session.undo()
  assert.deepEqual(engine.getText('p', 'body')!.toRuns(), original)
  assert.equal(engine.getAttr('r', 'documentFontFamily'), undefined)
})
