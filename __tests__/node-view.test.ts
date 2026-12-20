import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine } from '../src/core/index.ts'
import { BlockExtensionRegistry, createEditorRuntime, type BrowserRuntimeOptions } from '../src/browser/runtime.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}

function setup(t: TestContext, options: BrowserRuntimeOptions) {
  const engine = new DocumentEngine({
    documentId: 'view', schemaVersion: 1, rootId: 'page',
    blocks: { page: { type: 'page', attrs: {} }, p: { type: 'paragraph', attrs: {} }, h: { type: 'heading', attrs: { level: 1 } } },
    children: { page: ['p', 'h'] }, texts: { p: { body: [{ text: 'ABC' }] }, h: { body: [{ text: 'DEF' }] } },
  })
  const { window } = new JSDOM('<main></main>')
  const host = window.document.querySelector('main')!
  const runtime = createEditorRuntime(engine, host, options)
  const select = (blockId: string, offset = 1) => {
    const point = { blockId, slot: 'body', offset, assoc: 1 as const }
    assert.ok(runtime.setSelection({ anchor: point, focus: point }))
  }
  t.after(() => { runtime.dispose(); engine.dispose(); window.close() })
  return { engine, host, runtime, window, select }
}

test('节点自定义外壳与正文槽，属性和权限更新可复用或重建，销毁和选中通知各一次', t => {
  const calls: string[] = []
  const errors: unknown[] = []
  const { runtime, host, engine, select, window } = setup(t, {
    nodeViews: {
      paragraph({ document, readOnly, block }) {
        calls.push('mount ' + readOnly)
        const dom = document.createElement('section')
        const body = document.createElement('p')
        dom.append(body)
        return {
          dom, contentSlots: { body },
          update(next, context) {
            calls.push('update ' + context.readOnly)
            return next.id === block.id && context.readOnly === readOnly
          },
          selectNode() { calls.push('select') },
          deselectNode() { calls.push('deselect') },
          destroy() { calls.push('destroy') },
        }
      },
    },
    renderers: { paragraph() { calls.push('old renderer') } },
    onError: error => errors.push(error),
  })
  const body = runtime.getSlotElement('p', 'body')
  assert.equal(body, host.querySelector('section > p'))
  assert.equal(body?.textContent, 'ABC')
  select('p')
  select('p', 2)
  const input = new window.InputEvent('beforeinput', { inputType: 'insertText', data: '文', bubbles: true, cancelable: true })
  host.dispatchEvent(input)
  assert.equal(body?.textContent, 'AB文C')
  assert.equal(engine.getText('p', 'body')?.plainText(), 'AB文C')
  engine.execute([{ kind: 'block.setAttrs', id: 'p', patch: { set: { align: 'center' } } }])
  assert.equal(runtime.getSlotElement('p', 'body'), body)
  select('h')
  select('p')
  runtime.updateOptions({ readOnly: true, onError: error => errors.push(error) })
  const replaced = runtime.getSlotElement('p', 'body')
  assert.notEqual(replaced, body)
  assert.equal(replaced?.textContent, 'AB文C')
  assert.equal(host.getAttribute('contenteditable'), 'false')
  assert.equal(window.getSelection()?.focusNode?.parentElement?.closest('p'), replaced)
  assert.equal(runtime.selection?.focus.offset, 1)
  runtime.dispose()
  runtime.dispose()
  assert.deepEqual(calls, ['mount false', 'select', 'update false', 'deselect', 'select',
    'update true', 'deselect', 'destroy', 'mount true', 'select', 'deselect', 'destroy'])
  assert.deepEqual(errors, [])
})

test('节点事件在编辑器处理前放行，装饰变化不能屏蔽正文修复或干扰另一实例', async t => {
  const seen: string[] = []
  const { runtime, host, window, engine, select } = setup(t, {
    nodeViews: {
      paragraph({ document }) {
        const dom = document.createElement('aside')
        const button = document.createElement('button')
        button.setAttribute('contenteditable', 'false')
        dom.append(button)
        return {
          dom,
          stopEvent(event) { seen.push(event.type); return event.type === 'beforeinput' },
          ignoreMutation(record) { if (record.target === button) seen.push('button'); return true },
        }
      },
    },
  })
  const secondHost = window.document.createElement('main')
  window.document.body.append(secondHost)
  const second = createEditorRuntime(engine, secondHost)
  t.after(() => second.dispose())
  assert.equal(secondHost.querySelector('aside'), null)
  const button = host.querySelector('button')!
  const body = runtime.getSlotElement('p', 'body')!
  select('p')
  for (const target of [host, button]) {
    const input = new window.InputEvent('beforeinput', { inputType: 'insertText', data: 'X', bubbles: true, cancelable: true })
    assert.ok(target.dispatchEvent(input))
  }
  assert.equal(engine.revision, 0)
  button.textContent = 'ignored'
  body.textContent = 'unexpected'
  await Promise.resolve()
  assert.deepEqual(seen, ['beforeinput', 'beforeinput', 'button'])
  engine.execute([{ kind: 'text.delta', id: 'p', slot: 'body', delta: [{ insert: 'x' }] }])
  assert.equal(body.textContent, 'xABC')
  assert.equal(second.getSlotElement('p', 'body')?.textContent, 'xABC')
})

test('自定义子块容器跨清空和重插保持位置，节点工厂优先于旧扩展和宿主渲染器', async t => {
  const calls: string[] = []
  const extensions = await BlockExtensionRegistry.create([{
    schema: { type: 'panel', children: { allowed: ['paragraph'] } }, contractVersion: 1,
    renderer() { calls.push('extension') },
  }], { id: 'test.panel', version: 2 })
  const engine = new DocumentEngine({
    documentId: 'panel', rootId: 'root', schemaVersion: 2, schemaBundle: extensions.manifest.identity,
    blocks: { root: { type: 'page', attrs: {} }, box: { type: 'panel', attrs: {} }, p: { type: 'paragraph', attrs: {} } },
    children: { root: ['box'], box: ['p'] }, texts: { p: { body: [{ text: 'one' }] } },
  }, { schema: extensions.schema })
  const { window } = new JSDOM('<main></main>')
  const host = window.document.querySelector('main')!
  const runtime = createEditorRuntime(engine, host, {
    extensions, renderers: { panel() { calls.push('renderer') } },
    nodeViews: {
      panel({ document }) {
        const dom = document.createElement('article')
        const childrenHost = document.createElement('section')
        const header = document.createElement('header')
        header.append(childrenHost)
        dom.append(header)
        return { dom, childrenHost, destroy() { calls.push('panel') } }
      },
      paragraph({ document, block }) {
        const dom = document.createElement('p')
        return { dom, contentSlots: { body: dom }, destroy() { calls.push(block.id) } }
      },
    },
  })
  t.after(() => { runtime.dispose(); engine.dispose(); window.close() })
  const container = host.querySelector('article > header > section')!
  assert.equal(container.firstElementChild, runtime.getMountedElement('p'))
  engine.execute([{ kind: 'block.delete', id: 'p' }])
  assert.equal(container.childElementCount, 0)
  assert.equal(host.querySelector('article > header > section'), container)
  engine.execute([{ kind: 'block.insert', record: { id: 'q', type: 'paragraph', attrs: {} },
    parent: 'box', before: null, initialText: [{ text: 'two' }] }])
  assert.equal(container.firstElementChild, runtime.getMountedElement('q'))
  assert.equal(container.textContent, 'two')
  engine.execute([{ kind: 'block.delete', id: 'box' }])
  assert.deepEqual(calls, ['p', 'q', 'panel'])
})

test('无效节点和失败的销毁钩子独立上报，不破坏原来的渲染与编辑', t => {
  const errors: unknown[] = []
  const { runtime, host, engine } = setup(t, {
    nodeViews: {
      paragraph({ document }) {
        return {
          dom: document.createElement('article'), contentSlots: { body: document.createElement('div') },
          destroy() { throw new Error('destroy') },
        }
      },
    },
    renderers: { paragraph({ host }) { host.textContent = 'fallback' } },
    adapters: { fallbackRenderers: { paragraph({ host }) { host.textContent = 'adapter' } } },
    onError: error => errors.push(error),
  })
  assert.equal(errors.length, 2)
  assert.match(String(errors[0]), /NodeView/)
  assert.match(String(errors[1]), /destroy/)
  assert.equal(host.querySelector('article'), null)
  assert.equal(host.querySelector('[data-drawma-embed]')?.textContent, 'fallback')
  engine.execute([{ kind: 'text.delta', id: 'p', slot: 'body', delta: [{ insert: 'x' }] }])
  assert.equal(runtime.getSlotElement('p', 'body')?.textContent, 'xABC')
  const next = host.ownerDocument.createElement('main')
  assert.throws(() => createEditorRuntime(engine, next, {
    nodeViews: { unknown: ({ document }) => ({ dom: document.createElement('article') }) },
  }), /NodeView/)
  assert.equal(next.outerHTML, '<main></main>')
})

test('同一槽完成组字后切换到只读，未确认候选保留为冲突且不能进入文档', t => {
  const { engine, runtime, select, window, host } = setup(t, {
    nodeViews: {
      paragraph({ document }) {
        const dom = document.createElement('section')
        const body = document.createElement('div')
        dom.append(body)
        return { dom, contentSlots: { body } }
      },
    },
  })
  const compose = (type: string, data: string) => host.dispatchEvent(new window.CompositionEvent(type, { bubbles: true, data }))
  select('p')
  compose('compositionstart', '')
  compose('compositionupdate', '日')
  compose('compositionend', '日')
  const body = runtime.getSlotElement('p', 'body')
  assert.equal(body?.textContent, 'A日BC')
  compose('compositionstart', '')
  compose('compositionupdate', '月')
  runtime.updateOptions({ readOnly: true })
  compose('compositionend', '月')
  const drafts = runtime.drainCompositionConflicts()
  assert.deepEqual(drafts.map(draft => [draft.reason, draft.draft]), [['read-only', 'A日月BC']])
  assert.notEqual(body, runtime.getSlotElement('p', 'body'))
  assert.equal(runtime.getSlotElement('p', 'body')?.textContent, 'A日BC')
  assert.equal(engine.getText('p', 'body')?.plainText(), 'A日BC')
  assert.equal(engine.revision, 1)
})

test('节点可包裹表格，槽和表格列仍由运行时维护', t => {
  const engine = new DocumentEngine({
    documentId: 'grid', rootId: 'root', schemaVersion: 1,
    blocks: {
      root: { type: 'page', attrs: {} }, grid: { type: 'table', attrs: { columns: 1 } },
      row: { type: 'table-row', attrs: {} }, a: { type: 'table-cell', attrs: {} },
    },
    children: { root: ['grid'], grid: ['row'], row: ['a'] },
    texts: { a: { body: [{ text: '甲' }] } },
  })
  const { window } = new JSDOM('<main></main>')
  const host = window.document.querySelector('main')!
  const runtime = createEditorRuntime(engine, host, {
    nodeViews: {
      table({ document }) {
        const dom = document.createElement('figure')
        const table = document.createElement('table')
        const childrenHost = table.createTBody()
        dom.append(table)
        return { dom, childrenHost, update: () => true }
      },
    },
  })
  t.after(() => { runtime.dispose(); engine.dispose(); window.close() })
  const slot = runtime.getSlotElement('a', 'body')!
  assert.ok(host.querySelector('figure > table > tbody > tr > td')?.contains(slot))
  const point = { blockId: 'a', slot: 'body', offset: 1, assoc: 1 as const }
  assert.ok(runtime.setSelection({ anchor: point, focus: point }))
  assert.ok(runtime.resizeColumn(120))
  assert.equal(host.querySelector<HTMLElement>('colgroup > col')?.style.width, '120px')
  assert.equal(slot, runtime.getSlotElement('a', 'body'))
})

test('自定义列表由无序转有序时重新取得对应的原生子容器', t => {
  const engine = new DocumentEngine({
    documentId: 'list', rootId: 'root', schemaVersion: 1,
    blocks: { root: { type: 'page', attrs: {} }, list: { type: 'list', attrs: {} }, item: { type: 'list-item', attrs: {} } },
    children: { root: ['list'], list: ['item'] }, texts: { item: { body: [{ text: 'one' }] } },
  })
  const { window } = new JSDOM('<main></main>')
  const host = window.document.querySelector('main')!
  const containers: HTMLElement[] = []
  const runtime = createEditorRuntime(engine, host, {
    nodeViews: {
      list({ document, block }) {
        const dom = document.createElement('section')
        const childrenHost = document.createElement(block.attrs.ordered ? 'ol' : 'ul')
        containers.push(childrenHost)
        dom.append(childrenHost)
        return { dom, childrenHost, update: () => true }
      },
    },
  })
  t.after(() => { runtime.dispose(); engine.dispose(); window.close() })
  assert.equal(containers[0], host.querySelector('section > ul'))
  engine.execute([{ kind: 'block.setAttrs', id: 'list', patch: { set: { ordered: true } } }])
  assert.equal(containers[1], host.querySelector('section > ol'))
  assert.equal(containers[1].textContent, 'one')
})

test('自动分配文本槽的节点也不得绕过宿主只读权限', t => {
  const errors: unknown[] = []
  const { host } = setup(t, {
    readOnly: true,
    nodeViews: {
      paragraph({ document }) {
        const dom = document.createElement('div')
        dom.setAttribute('contenteditable', 'true')
        return { dom }
      },
    },
    onError: error => errors.push(error),
  })
  assert.equal(host.querySelector('[contenteditable="true"]'), null)
  assert.equal(errors.length, 1)
  assert.equal(host.querySelector('p')?.textContent, 'ABC')
})

test('节点工厂和更新期间的嵌套写入被拒绝，事件回调仍可编辑', t => {
  const { engine, window } = setup(t, {})
  const host = window.document.createElement('main')
  const errors: unknown[] = []
  const write = () => engine.execute([{ kind: 'text.delta', id: 'h', slot: 'body', delta: [{ insert: 'X' }] }])
  const view = createEditorRuntime(engine, host, {
    nodeViews: {
      paragraph({ document }) {
        const dom = document.createElement('section')
        const button = document.createElement('button')
        button.setAttribute('contenteditable', 'false')
        button.addEventListener('click', write)
        dom.append(button)
        assert.throws(write)
        return { dom, update() { assert.throws(write); return true } }
      },
    },
    onError: error => errors.push(error),
  })
  t.after(() => view.dispose())
  assert.equal(engine.revision, 0)
  view.updateOptions({ readOnly: true, onError: error => errors.push(error) })
  view.updateOptions({ readOnly: false, onError: error => errors.push(error) })
  assert.equal(engine.revision, 0)
  host.querySelector('button')!.click()
  assert.equal(engine.revision, 1)
  assert.equal(view.getSlotElement('h', 'body')?.textContent, 'XDEF')
  assert.deepEqual(errors, [])
})
