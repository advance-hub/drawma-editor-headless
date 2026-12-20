import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { DocumentEngine, DocumentError, DocumentSession, type DocumentSnapshot } from '@drawma/editor-headless'
import { createEditor, HistoryPlugin, type Editor } from '@drawma/editor-headless/editor'
import { mountDOMEditor } from '@drawma/editor-headless/browser'
import { NotePlugin, NOTE_MAX_LENGTH, type NoteState } from '../examples/note-plugin.ts'

const document: DocumentSnapshot = {
  schemaVersion: 1, documentId: 'notes', rootId: 'root',
  blocks: { root: { type: 'page', attrs: {} }, 'note-1': { type: 'heading', attrs: { level: 1 } } },
  children: { root: ['note-1'] }, texts: { 'note-1': { body: [{ text: 'Notes' }] } }, retiredIds: ['note-2'],
}
const state = (editor: Editor) => editor.getPluginState<NoteState>('notes')!

test('追加读取最新输入并跳过在用和退役编号，单次撤销重做同步顶层块数', async t => {
  let text = 'draft'
  const editor = await createEditor({ document, plugins: [HistoryPlugin(), NotePlugin({ text: () => text })] })
  t.after(() => editor.destroy())
  const { reader, commands } = editor
  const start = state(editor)
  assert.equal(start.blocks, 1)
  assert.ok(Object.isFrozen(start))
  const counts: number[] = []
  editor.subscribeState(() => counts.push(state(editor).blocks))
  text = '  记得带茶  '
  commands.appendNote()
  assert.deepEqual(reader.getChildren('root'), ['note-1', 'note-3'])
  assert.equal(reader.getBlock('note-3')?.type, 'paragraph')
  assert.equal(reader.getText('note-3', 'body')?.plainText(), '记得带茶')
  assert.equal(start.blocks, 1)
  commands.undo()
  assert.deepEqual(reader.getChildren('root'), ['note-1'])
  assert.equal(editor.getState().canUndo, false)
  text = 'later'
  commands.redo()
  assert.equal(reader.getText('note-3', 'body')?.plainText(), '记得带茶')
  commands.undo()
  commands.appendNote()
  assert.equal(reader.getText('note-4', 'body')?.plainText(), 'later')
  assert.deepEqual(counts, [2, 1, 2, 1, 2])
})

test('无效输入不提交也不消耗编号，合法代理对按两个 UTF-16 码元计数', async t => {
  let text = ''
  const editor = await createEditor({ document, plugins: [NotePlugin({ text: () => text })] })
  t.after(() => editor.destroy())
  const limit = '🌿'.repeat(NOTE_MAX_LENGTH / 2)
  for (text of ['', ' \t ', 'a\nb', 'a\rb', 'a\u2028b', 'x\ud800', limit + '!']) {
    assert.throws(() => editor.commands.appendNote(), error => error instanceof DocumentError && error.code === 'invalid-data')
  }
  assert.equal(editor.reader.revision, 0)
  assert.equal(state(editor).blocks, 1)
  text = limit
  editor.commands.appendNote()
  assert.equal(editor.reader.getText('note-3', 'body')?.plainText(), limit)
})

test('同一插件定义不跨实例共享编号，外部删除、合并和输入后仍保持正确的状态和编号', async t => {
  const engine = new DocumentEngine(document)
  const session = DocumentSession.local(engine)
  const plugin = NotePlugin({ text: () => 'note' })
  const a = await createEditor({ session, plugins: [plugin] })
  const b = await createEditor({ document, plugins: [plugin] })
  t.after(() => { a.destroy(); b.destroy(); session.dispose(); engine.dispose() })
  a.commands.appendNote()
  const previous = state(a)
  engine.execute([{ kind: 'text.delta', id: 'note-3', slot: 'body', delta: [{ insert: '+' }] }], { origin: 'remote' })
  assert.equal(state(a), previous)
  engine.execute([
    { kind: 'block.insert', record: { id: 'note-4', type: 'paragraph', attrs: {} }, parent: 'root', before: null },
    { kind: 'block.delete', id: 'note-4' },
    { kind: 'block.split', id: 'note-3', slot: 'body', offset: 1, newId: 'note-5' },
    { kind: 'block.merge', leftId: 'note-3', rightId: 'note-5', slot: 'body' },
  ], { origin: 'remote' })
  a.commands.appendNote()
  assert.deepEqual(a.reader.getChildren('root'), ['note-1', 'note-3', 'note-6'])
  assert.equal(state(b).blocks, 1)
  b.commands.appendNote()
  assert.deepEqual(b.reader.getChildren('root'), ['note-1', 'note-3'])
  assert.equal(state(a).blocks, 3)
})

test('默认和自定义快捷键在编辑区读取当前输入，组合输入期间跳过', async () => {
  const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
    JSDOM: new (html: string) => { window: Window & typeof globalThis }
  }
  for (const shortcut of [undefined, 'F2']) {
    const { window } = new JSDOM('<main></main><input>')
    const field = window.document.querySelector('input')!
    const editor = await createEditor({ document, plugins: [NotePlugin({ text: () => field.value, shortcut })] })
    try {
      const view = mountDOMEditor(editor, { host: window.document.querySelector('main')! })
      const point = { blockId: 'note-1', slot: 'body', offset: 2, assoc: 1 as const }
      assert.ok(view.runtime.setSelection({ anchor: point, focus: point }))
      const slot = view.runtime.getSlotElement(point.blockId, point.slot)!
      const key = (isComposing: boolean) => slot.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: shortcut ?? 'K', ctrlKey: !shortcut, shiftKey: !shortcut, bubbles: true, cancelable: true, isComposing,
      }))
      field.value = 'keyboard'
      key(true)
      assert.equal(editor.reader.revision, 0)
      assert.equal(key(false), false)
      assert.equal(editor.reader.revision, 1)
      assert.equal(editor.reader.getText('note-3', 'body')?.plainText(), field.value)
    } finally {
      editor.destroy()
      window.close()
    }
  }
})
