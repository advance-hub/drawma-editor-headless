import type { Operation } from '@drawma/editor-headless'
import { createEditor, HistoryPlugin, type Editor } from '@drawma/editor-headless/editor'
import { mountDOMEditor } from '@drawma/editor-headless/browser'
import { MarkdownPlugin, parseMarkdown } from '@drawma/editor-headless/markdown'
import { CheckItemExtension, checkItemRelease, checkItemView } from '../examples/check-item.ts'
import { createNestedList } from '../examples/nested-list.ts'
import { createTimetable, mountTimetable } from '../examples/table.ts'
import { createFieldNotes } from '../examples/field-notes.ts'
import { NotePlugin, type NoteState } from '../examples/note-plugin.ts'

export type Example = 'basic' | 'block' | 'plugin' | 'lists' | 'table'
const zh = () => document.querySelector('.drawma-home')?.getAttribute('lang') === 'zh-CN'
export const t = (en: string, cn: string) => zh() ? cn : en
export const get = (id: string) => document.getElementById(id)!
export const getEntry = () => document.querySelector<HTMLInputElement>('#entry')!
export const getFirstNote = () => t('06:15 · The mist lifted over the lake.', '06:15 · 湖面上的雾散了。')

export function exampleKey(name?: string | null): Example {
  return name === 'lists' || name === 'table' || name === 'block' || name === 'plugin' ? name : 'basic'
}

export const getLabels = () => ({
  table: {
    title: t('Ferry timetable', '渡船时刻表'), page: '03', guide: 'tables',
    panel: t('Cells', '单元格'),
    instruction: t('Drag across cells or select 2 × 2. Try cutting and pasting. Tab in the last cell adds a row.',
      '跨格拖选，或点击「选中 2 × 2」试试剪切和粘贴。在末格按 Tab 新增一行。'),
  },
  lists: {
    title: t('Itinerary', '出行路线'), page: '02', guide: 'lists',
    panel: t('Tree', '层级'),
    instruction: t('Place the cursor in Breakfast. Use Tab to indent and Shift + Tab to lift it back.', '将光标移到「湖边早餐」，按 Tab 缩进，再按 Shift + Tab 提升。'),
  },
  basic: {
    title: t('Field notes', '旅行手记'), page: '01', guide: 'browser',
    panel: t('Text runs', '文本片段'),
    instruction: t('Select a few words and try bold. Open Operations to see the edit.', '选中几个字并加粗，在「操作」中查看这次修改。'),
  },
  block: {
    title: t('Packing list', '行前清单'), page: '04', guide: 'extensions',
    panel: t('Items', '清单项'),
    instruction: t('Check an item or edit its text. Undo reverses one change at a time.', '勾选清单项或编辑文字，再试试撤销。'),
  },
  plugin: {
    title: t('Trail log', '沿途记录'), page: '05', guide: 'plugins',
    panel: t('State', '插件状态'),
    instruction: t('Append a note below or press F2 with the cursor in the editor.', '输入手记后点「追加」，或把光标放在正文中按 F2。'),
  },
})

function makeEditor(mode: Example) {
  if (mode === 'basic') return createFieldNotes(zh())
  if (mode === 'lists') return createNestedList(zh())
  if (mode === 'table') return createTimetable(zh())
  if (mode === 'plugin') return createEditor({
    document: parseMarkdown(t('# At the water’s edge\n\n05:40 · The first boat is out.', '# 在湖边\n\n05:40 · 第一条船出发了。'), { documentId: 'trail-log' }),
    plugins: [HistoryPlugin(), MarkdownPlugin(), NotePlugin({ text: () => getEntry().value, shortcut: 'F2' })],
  })
  return createEditor({
    extensions: [CheckItemExtension], release: checkItemRelease, plugins: [HistoryPlugin()],
    document: schema => ({
      documentId: 'packing-list', schemaVersion: schema.version, schemaBundle: schema.bundle, rootId: 'page',
      children: { page: ['title', 'camera', 'tea', 'pass'] },
      blocks: {
        page: { type: 'page', attrs: {} },
        title: { type: 'heading', attrs: { level: 1 } },
        camera: { type: 'check-item', attrs: { checked: true } },
        tea: { type: 'check-item', attrs: { checked: false } },
        pass: { type: 'check-item', attrs: { checked: false } },
      },
      texts: {
        title: { body: [{ text: t('Before sunrise', '日出之前') }] },
        camera: { body: [{ text: t('Charge the camera', '给相机充好电') }] },
        tea: { body: [{ text: t('Fill the thermos with tea', '带上一壶热茶') }] },
        pass: { body: [{ text: t('Pack the train tickets', '把车票放进背包') }] },
      },
    }),
  })
}

export interface Notebook {
  editor: Editor
  latest: readonly Operation[]
  dispose(): void
}

export async function openNotebook(mode: Example, changed: (record: Notebook) => void): Promise<Notebook> {
  const editor = await makeEditor(mode)
  const record: Notebook = { editor, latest: [], dispose() { unsubscribe(); editor.destroy() } }
  const unsubscribe = editor.reader.subscribe(commit => {
    record.latest = commit.ops
    changed(record)
  })
  return record
}

export function attach(mode: Example, editor: Editor, host: HTMLElement, onError: (error: unknown) => void) {
  if (mode === 'table') return mountTimetable(editor, host, getLabels().table.title, onError)
  return mountDOMEditor(editor, {
    host, browser: { accessibleName: getLabels()[mode].title, onError },
    nodeViews: mode === 'block' ? { 'check-item': checkItemView(t('Toggle packed item', '切换清单项')) } : undefined,
  })
}

export function inspect(mode: Example, notebook: Notebook, panel: string) {
  const { editor, latest } = notebook
  if (panel === 'ops') return latest
  if (panel === 'snapshot') return editor.reader.exportSnapshot()
  if (mode === 'plugin') return { notes: editor.getPluginState<NoteState>('notes'), keymap: editor.keymap, operations: latest }
  const { blocks, texts, children, rootId } = editor.reader.exportSnapshot()
  if (mode === 'basic') return texts
  if (mode === 'table') {
    const table = children[rootId]?.find(id => blocks[id].type === 'table')
    return table ? children[table].map(row =>
      children[row].map(id => editor.reader.getText(id, 'body')?.plainText() ?? '')) : []
  }
  if (mode === 'lists') {
    const branch = (id: string): unknown => {
      const items = children[id]?.map(branch)
      const text = editor.reader.getText(id, 'body')?.plainText()
      return { id, text, items }
    }
    return (children[rootId] ?? []).map(branch)
  }
  return (children[rootId] ?? []).filter(id => blocks[id].type === 'check-item').map(id => ({
    id, checked: blocks[id].attrs.checked, text: editor.reader.getText(id, 'body')?.plainText() ?? '',
  }))
}
