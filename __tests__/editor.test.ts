import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { defaultSchema, DocumentEngine, DocumentSession, type DocumentSnapshot } from '@drawma/editor-headless'
import { createEditor, HistoryPlugin, StandardKit, type DocumentExtension, type EditorPlugin,
  type EditorViewContext, type HistoryPluginState } from '@drawma/editor-headless/editor'

const document: DocumentSnapshot = {
  schemaVersion: 1, documentId: 'notes', rootId: 'page',
  blocks: { page: { type: 'page', attrs: {} }, p: { type: 'paragraph', attrs: {} } },
  children: { page: ['p'] }, texts: {},
}
const insert: EditorPlugin<number> = {
  key: 'insert',
  setup: () => ({
    state: { init: () => 0, apply: (_, n) => n + 1 },
    commands: {
      add: (_, text) => [{ kind: 'text.delta', id: 'p', slot: 'body', delta: [{ insert: String(text) }] }],
    },
  }),
}

test('高层入口保持无 DOM，无 React、Markdown 及浏览器代码', async () => {
  const { metafile } = await build({ entryPoints: ['src/editor/index.ts'], bundle: true, metafile: true,
    platform: 'node', format: 'esm', write: false })
  assert.deepEqual(Object.keys(metafile.inputs).filter(path => /\/(?:browser|react|marked)\//.test(path)), [])
})

test('调整插件优先级仍能注册历史，挂载中断由统一生命周期释放视图', async t => {
  const editor = await createEditor({ document,
    plugins: [insert, { ...HistoryPlugin(), priority: 1 }, {
      key: 'invalid', setup: () => ({ mount() { throw Error('failed') } }),
    }],
  })
  t.after(() => editor.destroy())
  editor.commands.add('x')
  editor.commands.undo()
  assert.equal(editor.reader.getText('p', 'body')?.plainText(), '')
  let released = 0
  assert.throws(() => editor.mount({ kind: 'adapter', host: {}, readOnly: false }, () => { released++ }))
  assert.equal(released, 1)
})

test('插件输入规则尊重宿主的改型能力限制', async t => {
  const engine = new DocumentEngine(document)
  const session = DocumentSession.local(engine)
  session.supportsEdit = () => false
  const editor = await createEditor({ session, plugins: [{
    key: 'style', setup: () => ({ inputRules: [() => [{
      kind: 'block.retype', id: 'p', expectedType: 'paragraph', type: 'heading', attrs: { level: 1 },
    }]] }),
  }] })
  t.after(() => { editor.destroy(); session.dispose(); engine.dispose() })
  assert.equal(editor.planInput({ blockId: 'p', slot: 'body', offset: 0, assoc: 1 }, ' '), undefined)
})

test('标准预设沿用原合同，版本化命令、插件状态与一个会话的历史一致', async t => {
  const editor = await createEditor({ document, extensions: [StandardKit], presets: [{ plugins: [insert, HistoryPlugin()] }] })
  t.after(() => editor.destroy())
  assert.equal(editor.reader.schema, defaultSchema)
  const status = editor.getPluginState<HistoryPluginState>('history')!
  const states: boolean[] = []
  editor.subscribeState(state => states.push(state.canUndo))
  const stale = editor.plan('add', 'old')
  editor.commands.add('one')
  assert.equal(status.canUndo, true)
  assert.throws(() => editor.apply(stale))
  editor.commands.undo()
  assert.equal(status.canRedo, true)
  assert.equal(editor.reader.getText('p', 'body')?.plainText(), '')
  editor.dispatch('redo')
  assert.deepEqual(states, [true, false, true])
  assert.equal(editor.reader.getText('p', 'body')?.plainText(), 'one')
  assert.equal(editor.getPluginState<number>('insert'), 3)
  assert.throws(() => editor.dispatch('constructor'))
  assert.equal(Object.hasOwn(editor.commands, 'toString'), false)
  editor.destroy()
  assert.throws(() => editor.commands.add('late'))
  assert.throws(() => editor.reader.exportSnapshot())
})

test('新建扩展文档使用签发身份，已有文档校验摘要，行为不改变合同', async t => {
  const counter: DocumentExtension = { schema: { type: 'counter' }, contractVersion: 1,
    commands: { set: (_, block, n) => [{ kind: 'block.setAttrs', id: block.id, patch: { set: { n: Number(n) } } }] } }
  const release = { id: 'test.editor.counter', version: 2 }
  const editor = await createEditor({
    document: schema => ({ ...document, schemaVersion: schema.version, schemaBundle: schema.bundle,
      blocks: { ...document.blocks, c: { type: 'counter', attrs: {} } }, children: { page: ['p', 'c'] } }),
    release, presets: [{ extensions: [counter] }],
  })
  t.after(() => editor.destroy())
  editor.commands['counter.set']({ blockId: 'c', input: 12 })
  assert.equal(editor.reader.getAttr('c', 'n'), 12)
  assert.throws(() => editor.commands['counter.set']({ blockId: 'p', input: 1 }))
  const snapshot = editor.reader.exportSnapshot()
  const reopened = await createEditor({ document: snapshot, extensions: [counter], release, plugins: [insert] })
  reopened.destroy()
  await assert.rejects(createEditor({ document: snapshot, extensions: [counter] }))
  await assert.rejects(createEditor({ document: snapshot, release, extensions: [{ ...counter, contractVersion: 2 }] }))
  await assert.rejects(createEditor({ document, extensions: [StandardKit, StandardKit] }))
})

test('借用会话保留权限和资源，编辑器关闭后解绑所有视图与状态订阅', async t => {
  const engine = new DocumentEngine(document)
  let allow = false
  const session = DocumentSession.local(engine, { assertWrite() { if (!allow) throw Error('denied') } })
  t.after(() => { session.dispose(); engine.dispose() })
  const editor = await createEditor({ session, plugins: [insert] })
  const events: string[] = []
  editor.subscribeState(() => events.push('change'))
  for (const name of ['one', 'two']) editor.mount({ kind: 'test', host: name, readOnly: false }, () => events.push(name))
  assert.throws(() => editor.commands.add('x'), /denied/)
  assert.equal(engine.revision, 0)
  allow = true
  editor.commands.add('x')
  editor.destroy()
  session.undo()
  assert.equal(engine.revision, 2)
  assert.deepEqual(events, ['change', 'two', 'one'])
  const locked = await createEditor({ session, plugins: [insert, HistoryPlugin()], readOnly: true })
  assert.throws(() => locked.commands.add('x'))
  assert.throws(() => locked.commands.redo())
  locked.destroy()
})

test('装配失败、挂载失败和卸载后的视图不能通过保留的回调写入', async t => {
  const events: string[] = []
  let context: EditorViewContext | undefined
  const capture: EditorPlugin = { key: 'capture', setup: () => ({
    mount(view) { context = view; return () => events.push('unmount') },
    destroy: () => events.push('destroy'),
  }) }
  await assert.rejects(createEditor({ document, plugins: [capture, {
    key: 'broken', setup: () => ({ keymap: { F1: 'missing' } }),
  }] }), /未知命令/)
  const editor = await createEditor({ document, plugins: [insert, capture, {
    key: 'fail', setup: () => ({ mount(view) { if (!view.host) throw Error('mount') } }),
  }] })
  t.after(() => editor.destroy())
  assert.throws(() => editor.mount({ kind: 'test', host: null, readOnly: false }, () => {}), /mount/)
  assert.throws(() => context!.dispatch('add', 'bad'))
  const view = editor.mount({ kind: 'test', host: {}, readOnly: false }, () => events.push('release'))
  context!.dispatch('add', 'ok')
  view.destroy()
  assert.throws(() => context!.dispatch('add', 'late'))
  assert.equal(editor.reader.revision, 1)
  editor.destroy()
  assert.deepEqual(events, ['destroy', 'unmount', 'unmount', 'release', 'destroy'])
})
