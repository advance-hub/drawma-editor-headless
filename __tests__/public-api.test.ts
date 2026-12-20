import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { DocumentEngine, DocumentSession } from '@drawma/editor-headless'
import { DocumentExtensionRegistry, type EditorExtension } from '@drawma/editor-headless/extensions'
import { ReactiveDocument } from '@drawma/editor-headless/reactive'

test('核心、命令与扩展不引入 DOM、React 或样式，浏览器入口也不需要 React', async () => {
  for (const browser of [false, true]) {
    const entryPoints = browser ? ['src/browser/runtime.ts', 'src/browser/commands.ts'] :
      ['src/index.ts', 'src/extensions.ts', 'src/reactive/index.ts', 'src/derived/index.ts']
    const { metafile } = await build({ entryPoints, bundle: true, write: false, metafile: true,
      platform: browser ? 'browser' : 'node', format: 'esm', outdir: 'dist' })
    const inputs = Object.keys(metafile.inputs)
    assert.deepEqual(inputs.filter(path => /(^|\/)(react|react-dom)\/|\.s?css$/.test(path)), [])
    if (!browser) assert.deepEqual(inputs.filter(path => path.startsWith('src/browser/')), [])
  }
})

test('自定义命令、响应式订阅、过期计划和撤销在无 DOM 环境共享同一会话', async t => {
  const extension: EditorExtension = {
    schema: { type: 'counter' }, contractVersion: 1,
    commands: {
      increment(reader, block) {
        const value = Number(reader.getAttr(block.id, 'count'))
        return [{ kind: 'block.setAttrs', id: block.id, patch: { set: { count: value + 1 } } }]
      },
    },
  }
  const release = { id: 'test.counter', version: 1 }
  const registry = await DocumentExtensionRegistry.create([extension], release)
  await assert.rejects(DocumentExtensionRegistry.create([{ ...extension, contractVersion: 2 }], registry.manifest.identity))
  const engine = new DocumentEngine({
    schemaVersion: registry.schema.version, schemaBundle: registry.manifest.identity, documentId: 'count', rootId: 'root',
    blocks: { root: { type: 'page', attrs: {} }, c: { type: 'counter', attrs: { count: 0 } } },
    children: { root: ['c'] }, texts: {},
  }, { schema: registry.schema })
  const session = DocumentSession.local(engine)
  const state = new ReactiveDocument(session.reader)
  const count = state.computed(reader => reader.getAttr('c', 'count'))
  const updates: unknown[] = []
  const stop = count.subscribe(() => updates.push(count.get()))
  t.after(() => { stop(); count.dispose(); state.dispose(); session.dispose(); engine.dispose() })
  assert.equal(count.get(), 0)
  const plan = registry.plan(session.reader, 'c', 'increment')
  session.apply(plan)
  assert.throws(() => session.apply(plan))
  assert.equal(count.get(), 1)
  session.undo()
  assert.equal(count.get(), 0)
  session.redo()
  assert.equal(count.get(), 1)
  assert.deepEqual(updates, [1, 0, 1])
})
