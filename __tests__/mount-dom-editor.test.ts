import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import type { DocumentSnapshot } from '@drawma/editor-headless'
import { createEditor, HistoryPlugin, type EditorPlugin, type EditorViewContext } from '@drawma/editor-headless/editor'
import { BrowserClipboardPlugin, mountDOMEditor } from '@drawma/editor-headless/browser'
import { MarkdownPlugin } from '@drawma/editor-headless/markdown'
import { AnnotationStore, CommentPlugin } from '@drawma/editor-headless/comments'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}
const document: DocumentSnapshot = {
  schemaVersion: 1, documentId: 'note', rootId: 'page',
  blocks: { page: { type: 'page', attrs: {} }, p: { type: 'paragraph', attrs: {} } },
  children: { page: ['p'] }, texts: { p: { body: [{ text: '#' }] } },
}
const cursor = (offset: number) => {
  const point = { blockId: 'p', slot: 'body', offset, assoc: 1 as const }
  return { anchor: point, focus: point }
}
function setup(t: TestContext) {
  const { window } = new JSDOM('<main class="old" style="--color: red"></main><aside></aside>')
  t.after(() => window.close())
  return { window, host: window.document.querySelector('main')!, other: window.document.querySelector('aside')! }
}

test('两个视图共享正文、输入规则、历史和评论，主题、写入权限与插件资源独立', async t => {
  const { window, host, other } = setup(t)
  const store = new AnnotationStore()
  const contexts: EditorViewContext[] = []
  const released: unknown[] = []
  const editor = await createEditor({ document, plugins: [HistoryPlugin(), MarkdownPlugin(), CommentPlugin({ store }), {
    key: 'views', setup: () => ({ mount(view) { contexts.push(view); return () => { released.push(view.host) } } }),
  }] })
  t.after(() => editor.destroy())
  const primary = mountDOMEditor(editor, {
    host, theme: { className: 'old new', variables: { '--color': 'blue', '--padding': '2px' } },
    nodeViews: { paragraph: ctx => {
      assert.equal(ctx.editor, editor)
      const dom = ctx.document.createElement('section')
      const body = ctx.document.createElement('p')
      dom.append(body)
      return { dom, contentSlots: { body } }
    } },
  })
  let readOnlyEditor
  const preview = mountDOMEditor(editor, { host: other, readOnly: true, nodeViews: {
    paragraph: ctx => { readOnlyEditor = ctx.editor; return { dom: ctx.document.createElement('article') } },
  } })
  assert.equal(readOnlyEditor, undefined)
  assert.equal(other.contentEditable === 'true', false)
  assert.equal(other.getAttribute('contenteditable'), 'false')
  assert.equal(host.querySelector('section p')?.textContent, '#')
  assert.equal(host.style.getPropertyValue('--color'), 'blue')
  assert.throws(() => contexts[1].dispatch('undo'))
  store.create({ id: 'test', author: 'user', content: 'note', range: { blockId: 'p', slot: 'body', from: 0, to: 1 } })
  assert.ok(primary.runtime.setSelection(cursor(1)))
  const type = (isComposing: boolean) => new window.InputEvent('beforeinput', {
    inputType: 'insertText', data: ' ', isComposing, bubbles: true, cancelable: true,
  })
  host.dispatchEvent(type(true))
  other.dispatchEvent(type(false))
  assert.equal(editor.reader.revision, 0)
  assert.equal(host.dispatchEvent(type(false)), false)
  assert.equal(editor.reader.getBlock('p')?.type, 'heading')
  assert.ok(other.querySelector('[data-drawma-type="heading"]'))
  assert.equal(store.getState().threads[0].anchor.status, 'detached')
  primary.runtime.applyHistory('undo')
  assert.equal(other.textContent, '#')
  assert.equal(editor.reader.getBlock('p')?.type, 'paragraph')
  primary.destroy()
  assert.equal(host.className, 'old')
  assert.equal(host.style.getPropertyValue('--color'), 'red')
  assert.equal(host.style.getPropertyValue('--padding'), '')
  assert.equal(host.childNodes.length, 0)
  assert.equal(preview.destroyed, false)
  assert.throws(() => contexts[0].dispatch('undo'))
  editor.destroy()
  assert.ok(preview.destroyed)
  assert.deepEqual(released, [host, other])
  assert.equal(other.childNodes.length, 0)
})

test('快捷键尊重节点事件、组合输入、原生剪贴板和历史，插件按优先级处理一次', async t => {
  const { window, host } = setup(t)
  const action = (key: string, priority: number): EditorPlugin => ({ key, priority, setup: () => ({
    commands: { [key]: () => [{ kind: 'text.delta', id: 'p', slot: 'body', delta: [{ insert: key }] }] },
    keymap: { 'Mod+K': key, 'Mod+V': key, F2: key },
  }) })
  const editor = await createEditor({ document, plugins: [HistoryPlugin(), action('low', 0), action('high', 1)] })
  t.after(() => editor.destroy())
  const view = mountDOMEditor(editor, { host, nodeViews: {
    paragraph: ({ document }) => ({
      dom: document.createElement('section'),
      stopEvent: event => event instanceof window.KeyboardEvent && event.key === 'F2',
    }),
  } })
  const slot = view.runtime.getSlotElement('p', 'body')!
  assert.ok(view.runtime.setSelection(cursor(1)))
  const send = (key: string, isComposing = false) => slot.dispatchEvent(new window.KeyboardEvent('keydown',
    { key, ctrlKey: key !== 'F2', bubbles: true, cancelable: true, isComposing }))
  send('F2')
  send('k', true)
  send('v')
  assert.equal(editor.reader.revision, 0)
  assert.equal(send('k'), false)
  assert.equal(host.textContent, 'high#')
  assert.equal(editor.reader.revision, 1)
  editor.commands.undo()
  assert.equal(host.textContent, '#')
})

test('挂载失败归还容器，行内视图不污染快照', async t => {
  const { host } = setup(t)
  const editor = await createEditor({ document: { ...document,
    texts: { p: { body: [{ atomId: 'a', atomType: 'formula', attrs: { latex: 'x' } }] } } },
    plugins: [{ key: 'fail', setup: () => ({ mount() { throw Error('mount failure') } }) }],
  })
  t.after(() => editor.destroy())
  let shown = ''
  assert.throws(() => mountDOMEditor(editor, { host, theme: { className: 'added' },
    atomViews: { formula({ host }) { shown = host.textContent = 'decorated' } } }), /mount failure/)
  assert.equal(shown, 'decorated')
  assert.equal(host.className, 'old')
  assert.equal(host.getAttribute('contenteditable'), null)
  assert.equal(host.childNodes.length, 0)
  assert.ok(!JSON.stringify(editor.reader.exportSnapshot()).includes('decorated'))
})

test('剪贴板插件拦截原生粘贴和 beforeinput，卸载时移除监听器', async t => {
  const { host, window } = setup(t)
  const events: string[] = []
  const editor = await createEditor({ document, plugins: [BrowserClipboardPlugin({
    handle(event) { events.push(event.type); return false },
  })] })
  t.after(() => editor.destroy())
  const view = mountDOMEditor(editor, { host })
  const paste = () => new window.Event('paste', { cancelable: true })
  assert.equal(host.dispatchEvent(paste()), false)
  const before = new window.InputEvent('beforeinput', { inputType: 'insertFromPaste', cancelable: true })
  assert.equal(host.dispatchEvent(before), false)
  view.destroy()
  assert.equal(host.dispatchEvent(paste()), true)
  assert.deepEqual(events, ['paste', 'beforeinput'])
  assert.equal(editor.reader.revision, 0)
})
