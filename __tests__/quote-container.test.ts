import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine } from '../src/core/index.ts'
import { BlockExtensionRegistry, createEditorRuntime } from '../src/browser/runtime.ts'
import { planUnquote, indentOperation } from '../src/browser/commands.ts'
import { copyChildren } from '../src/browser/clipboard-children.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}

async function setup(t: TestContext, type: string, enabled: boolean, middle = false) {
  const extensions = await BlockExtensionRegistry.create([{
    schema: { type, ...(enabled && { quoteContainer: true as const }), children: { allowed: ['paragraph'], min: 1 } },
    contractVersion: 1, renderer() {},
  }], { id: 'test.quote', version: 2 })
  const ids = middle ? ['a', 'b', 'c'] : ['a']
  const engine = new DocumentEngine({
    rootId: 'page', documentId: 'doc', schemaVersion: 2, schemaBundle: extensions.manifest.identity,
    blocks: {
      page: { type: 'page', attrs: {} }, box: { type, attrs: { indent: 2, custom: 'keep' } },
      ...Object.fromEntries(ids.map(id => [id, { type: 'paragraph', attrs: {} }])),
    },
    children: { page: ['box'], box: ids },
    texts: Object.fromEntries(ids.map(id => [id, { body: [{ text: id }] }])),
  }, { schema: extensions.schema })
  const { window } = new JSDOM('<main></main>')
  const host = window.document.querySelector('main')!
  const runtime = createEditorRuntime(engine, host, { extensions })
  t.after(() => { runtime.dispose(); engine.dispose(); window.close() })
  const el = window.document.createElement('div')
  copyChildren(engine, ['box'], el, undefined, [])
  const point = { blockId: 'a', slot: 'body', offset: 0, assoc: 1 as const }
  runtime.setSelection({ anchor: point, focus: point })
  const backspace = () => host.dispatchEvent(new window.InputEvent('beforeinput', {
    inputType: 'deleteContentBackward', bubbles: true, cancelable: true,
  }))
  return { engine, host, el, backspace, digest: extensions.manifest.identity.digest }
}

test('自定义容器即使与 HTML 引用标签同名也不会被退格解包', async t => {
  const { engine, host, el, backspace } = await setup(t, 'blockquote', false)
  backspace()
  assert.equal(engine.revision, 0)
  assert.equal(engine.getParent('a'), 'box')
  assert.equal(engine.getBlock('box')?.attrs.custom, 'keep')
  assert.equal(planUnquote(engine, 'box', ['a'], 0), undefined)
  assert.equal(indentOperation(engine, 'box', 1), undefined)
  assert.equal(host.querySelector('blockquote'), null)
  assert.equal(el.firstElementChild?.localName, 'div')
  assert.equal(el.firstElementChild?.hasAttribute('data-drawma-indent'), false)
})

test('引用行为只允许声明在容器，已签发的扩展不能被原地换掉行为', async () => {
  const release = { id: 'test.guard', version: 2 }
  const schema = { type: 'citation', quoteContainer: true as const }
  const item = { contractVersion: 1, renderer() {}, schema }
  await assert.rejects(BlockExtensionRegistry.create([item], release), /引用容器/)
  const container = { ...schema, children: { allowed: ['paragraph'] } }
  await assert.rejects(BlockExtensionRegistry.create([
    { ...item, schema: { ...container, slots: { body: {} } } },
  ], release), /引用容器/)
  const registry = await BlockExtensionRegistry.create([{ ...item, schema: container }], release)
  const changed = { ...item, schema: { type: schema.type, children: container.children } }
  assert.throws(() => new BlockExtensionRegistry([changed], registry.manifest.identity), /清单/)
})

test('异名引用显式启用后可缩进、复制并用退格解包，声明不改变存储合同', async t => {
  const plain = await setup(t, 'citation', false)
  const { engine, host, el, backspace, digest } = await setup(t, 'citation', true)
  assert.equal(plain.digest, digest)
  assert.ok(host.querySelector('blockquote'))
  assert.equal(el.firstElementChild?.localName, 'blockquote')
  assert.equal(el.firstElementChild?.getAttribute('data-drawma-indent'), '2')
  assert.ok(indentOperation(engine, 'box', 1))
  backspace()
  assert.equal(engine.getParent('a'), 'page')
  assert.equal(engine.getBlock('box'), undefined)
  assert.equal(plain.engine.getParent('a'), 'box')
})

test('解包中段保留左右容器的实际类型和属性，拒绝错位与空选择', async t => {
  const { engine } = await setup(t, 'citation', true, true)
  assert.equal(planUnquote(engine, 'box', ['a'], 1), undefined)
  assert.equal(planUnquote(engine, 'box', [], 0), undefined)
  engine.execute(planUnquote(engine, 'box', ['b'], 1)!())
  const [left, item, right] = engine.getChildren('page')
  assert.equal(item, 'b')
  assert.equal(engine.getBlock(right)?.type, 'citation')
  assert.deepEqual(engine.getBlock(right)?.attrs, engine.getBlock(left)?.attrs)
  assert.deepEqual(engine.getChildren(right), ['c'])
})
