import assert from 'node:assert/strict'
import test from 'node:test'
import { createEditor, HistoryPlugin } from '@drawma/editor-headless/editor'
import { MarkdownPlugin, parseMarkdown } from '@drawma/editor-headless/markdown'

test('Markdown 行首输入规则一次提交，可撤销，非匹配输入交还宿主', async t => {
  for (const [prefix, type] of [['##', 'heading'], ['>', 'quote']]) {
    const document = parseMarkdown('start')
    const editor = await createEditor({
      document: { ...document, texts: { b1: { body: [{ text: prefix }] } } },
      plugins: [HistoryPlugin(), MarkdownPlugin()],
    })
    t.after(() => editor.destroy())
    const point = { blockId: 'b1', slot: 'body', offset: prefix.length, assoc: 1 as const }
    assert.equal(editor.planInput(point, 'a'), undefined)
    assert.equal(editor.planInput({ ...point, offset: 0 }, ' '), undefined)
    const plan = editor.planInput(point, ' ')!
    assert.equal(editor.reader.revision, 0)
    editor.apply(plan)
    assert.equal(editor.reader.getBlock('b1')?.type, type)
    assert.equal(editor.reader.getText('b1', 'body')?.plainText(), '')
    editor.commands.undo()
    assert.equal(editor.reader.getBlock('b1')?.type, 'paragraph')
    assert.equal(editor.reader.getText('b1', 'body')?.plainText(), prefix)
  }
})
