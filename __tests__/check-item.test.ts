import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'
import { captureEditBase, type DocumentSnapshot, type SchemaRegistry } from '@drawma/editor-headless'
import { createEditor, HistoryPlugin } from '@drawma/editor-headless/editor'
import { CheckItemExtension, checkItemRelease, checkItemView } from '../examples/check-item.ts'

const options = { extensions: [CheckItemExtension], release: checkItemRelease, plugins: [HistoryPlugin()] }
const trip = (schema: SchemaRegistry): DocumentSnapshot => ({
  documentId: 'trip', rootId: 'page', schemaVersion: schema.version, schemaBundle: schema.bundle,
  blocks: { page: { type: 'page', attrs: {} }, tea: { type: 'check-item', attrs: { checked: false } } },
  children: { page: ['tea'] }, texts: { tea: { body: [{ text: '带热茶' }] } },
})

test('校验器摘要对应模板中的独立规则行，改动视图不会改变它', async () => {
  const source = await readFile(new URL('../examples/check-item.ts', import.meta.url), 'utf8')
  const line = source.split(/\r?\n/).find(text => text.startsWith('const validateAttrs = '))
  assert.ok(line)
  assert.equal(createHash('sha256').update(line).digest('hex'), CheckItemExtension.validatorDigest)
})

test('无 DOM 的清单命令可撤销、重做，保存后以相同的合同重开', async t => {
  const editor = await createEditor({ ...options, document: trip })
  t.after(() => editor.destroy())
  const checked = () => editor.reader.getAttr('tea', 'checked')
  editor.dispatch('check-item.toggle', { blockId: 'tea' })
  assert.equal(checked(), true)
  editor.commands.undo()
  assert.equal(checked(), false)
  editor.commands.redo()
  assert.equal(checked(), true)
  const snapshot = editor.reader.exportSnapshot()
  const reopened = await createEditor({ ...options, document: snapshot })
  t.after(() => reopened.destroy())
  assert.deepEqual(reopened.reader.exportSnapshot(), snapshot)
  await assert.rejects(createEditor({ ...options, document: snapshot, release: { ...checkItemRelease, version: 2 } }))
})

test('拒绝缺失或非布尔的勾选值和错误目标，版本和历史保持不变', async t => {
  const editor = await createEditor({ ...options, document: trip })
  t.after(() => editor.destroy())
  const snapshot = editor.reader.exportSnapshot()
  await assert.rejects(createEditor({ ...options, document: { ...snapshot,
    blocks: { ...snapshot.blocks, tea: { type: 'check-item', attrs: {} } } } }))
  for (const checked of [1, 'false', null]) {
    assert.throws(() => editor.apply({ ...captureEditBase(editor.reader), ops: [
      { kind: 'block.setAttrs', id: 'tea', patch: { set: { checked } } },
    ] }))
  }
  assert.throws(() => editor.dispatch('check-item.toggle', { blockId: 'page' }))
  assert.equal(editor.reader.revision, 0)
  assert.equal(editor.getState().canUndo, false)
})

test('可写与只读视图共享正文，按钮保留原生键盘行为，销毁后不再写入', async t => {
  const { mountDOMEditor } = await import('@drawma/editor-headless/browser')
  const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
    JSDOM: new (html: string) => { window: Window & typeof globalThis }
  }
  const { window } = new JSDOM('<main></main><aside></aside>')
  const editor = await createEditor({ ...options, document: trip })
  t.after(() => { editor.destroy(); window.close() })
  const nodeViews = { 'check-item': checkItemView('切换旅行清单') }
  const host = window.document.querySelector('main')!
  const view = mountDOMEditor(editor, { host, nodeViews })
  const preview = window.document.querySelector('aside')!
  mountDOMEditor(editor, { host: preview, nodeViews, readOnly: true })
  const button = host.querySelector<HTMLButtonElement>('button.check-toggle[role="checkbox"]')!
  const locked = preview.querySelector<HTMLButtonElement>('button')!
  assert.equal(button.getAttribute('aria-label'), '切换旅行清单')
  assert.equal(locked.disabled, true)
  locked.click()
  assert.equal(editor.reader.revision, 0)
  const body = view.runtime.getSlotElement('tea', 'body')!
  assert.equal(window.document.getElementById(button.getAttribute('aria-describedby') ?? ''), body)
  assert.equal(window.document.getElementById(locked.getAttribute('aria-describedby') ?? ''), preview.querySelector('p'))
  const point = { blockId: 'tea', slot: 'body', offset: 3, assoc: 1 as const }
  assert.ok(view.runtime.setSelection({ anchor: point, focus: point }))
  host.dispatchEvent(new window.InputEvent('beforeinput', {
    bubbles: true, cancelable: true, inputType: 'insertText', data: '！',
  }))
  assert.equal(body.textContent, '带热茶！')
  button.focus()
  // JSDOM 不合成键盘产生的原生 click，先检查编辑器未吞键，再单独触发一次。
  assert.ok(button.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  button.click()
  assert.equal(window.document.activeElement, button)
  assert.equal(host.querySelector('.check-item')?.getAttribute('data-checked'), 'true')
  assert.equal(locked.getAttribute('aria-checked'), 'true')
  assert.equal(button.getAttribute('aria-checked'), 'true')
  assert.equal(editor.reader.revision, 2)
  editor.commands.undo()
  assert.equal(button.getAttribute('aria-checked'), 'false')
  assert.equal(view.runtime.getSlotElement('tea', 'body'), body)
  assert.equal(preview.querySelector('p')?.textContent, '带热茶！')
  view.destroy()
  button.click()
  assert.equal(editor.reader.revision, 3)
})
