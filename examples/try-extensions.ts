import { createEditor, HistoryPlugin } from '@drawma/editor-headless/editor'
import { CheckItemExtension, checkItemRelease } from './check-item.ts'
import { NotePlugin, type NoteState } from './note-plugin.ts'

// 区块定义跟随文档，行为插件可以在重开时移除。
const contract = { extensions: [CheckItemExtension], release: checkItemRelease }
const editor = await createEditor({
  ...contract,
  document: schema => ({
    schemaVersion: schema.version, schemaBundle: schema.bundle,
    documentId: 'trip', rootId: 'page',
    blocks: {
      page: { type: 'page', attrs: {} },
      tea: { type: 'check-item', attrs: { checked: false } },
    },
    children: { page: ['tea'] },
    texts: { tea: { body: [{ text: 'Pack tea' }] } },
  }),
  plugins: [HistoryPlugin(), NotePlugin({ text: () => 'Catch the 05:40 train' })],
})

function inspect(action: string) {
  console.log(action, {
    checked: editor.reader.getAttr('tea', 'checked'),
    blocks: editor.getPluginState<NoteState>('notes')?.blocks,
  })
}

try {
  inspect('start')
  editor.commands['check-item.toggle']({ blockId: 'tea' })
  inspect('toggle')
  editor.commands.appendNote()
  inspect('append')
  editor.commands.undo()
  inspect('undo')
  editor.commands.redo()
  inspect('redo')

  const reopened = await createEditor({ ...contract, document: editor.reader.exportSnapshot() })
  try {
    const [, note] = reopened.reader.getChildren(reopened.reader.rootId)
    console.log('reopen', reopened.reader.getText(note, 'body')?.plainText())
  } finally {
    reopened.destroy()
  }
} finally {
  editor.destroy()
}
