import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { DocumentEngine, DocumentError, type Point } from '../src/core/index.ts'
import { DocumentSession } from '../src/session.ts'
import { planDocumentEdit } from '../src/commands.ts'
import { PLUGIN_API_VERSION, PluginManager, type EditorPlugin, type EditorViewContext, type PluginContext } from '../src/editor/plugins.ts'

function document(t: TestContext) {
  const engine = new DocumentEngine({
    schemaVersion: 1, documentId: 'test', rootId: 'root',
    blocks: { root: { type: 'page', attrs: {} }, p: { type: 'paragraph', attrs: {} } },
    children: { root: ['p'] }, texts: {},
  })
  const session = DocumentSession.local(engine)
  t.after(() => { session.dispose(); engine.dispose() })
  const source = {
    reader: session.reader, getSessionState: () => session.getState(), subscribeState: session.subscribeState.bind(session),
  }
  return { engine, session, source }
}

const point: Point = { blockId: 'p', slot: 'body', offset: 0, assoc: 1 }
const view = (kind: string): EditorViewContext => ({ kind, host: {}, readOnly: true, dispatch() {} })

test('先完整校验插件图，非法定义和循环都不会调用前序插件', t => {
  const { source } = document(t)
  let started = 0
  const plugin = { key: 'one', setup() { started++; return {} } }
  const other = { ...plugin, key: 'two' }
  const invalid: EditorPlugin[][] = [
    [plugin], [{ ...other, key: '' }], [{ ...other, key: '__proto__' }],
    [{ ...other, priority: Number.NaN }], [{ ...other, apiVersion: PLUGIN_API_VERSION + 1 }],
    [{ ...other, requires: ['missing'] }], [{ ...other, conflicts: ['one'] }],
    [{ ...other, requires: ['two'] }],
    [{ ...other, requires: ['three'] }, { ...other, key: 'three', requires: ['two'] }],
  ]
  for (const extra of invalid) {
    assert.throws(() => new PluginManager([plugin, ...extra], source),
      error => error instanceof DocumentError && error.code === 'invalid-data')
  }
  assert.equal(started, 0)
})

test('就绪节点按优先级和声明顺序竞争，命令与输入规则使用同一顺序', t => {
  const { session, source } = document(t)
  const trace: string[] = []
  const plugin = (key: string, priority: number, requires: string[] = []): EditorPlugin<string> => ({
    key, priority, requires, apiVersion: PLUGIN_API_VERSION,
    setup(context) {
      trace.push(key)
      for (const dependency of requires) assert.equal(context.getState(dependency), dependency)
      return {
        state: { init: () => key, apply: (_commit, previous) => previous },
        commands: { [key]: () => [{ kind: 'text.delta', id: 'p', slot: 'body', delta: [{ insert: key }] }] },
        keymap: { 'Mod-X': key },
        inputRules: [(reader, selection, input) => {
          trace.push(`${key}:${selection.blockId}:${input}:${reader.revision}`)
          return undefined
        }],
        destroy() { trace.push('-' + key) },
      }
    },
  })
  const manager = new PluginManager([
    plugin('dependent', 99, ['base']), plugin('first', 8), plugin('base', 5), plugin('later', 5),
  ], source)
  assert.deepEqual(trace.splice(0), ['first', 'base', 'dependent', 'later'])
  assert.deepEqual(Object.keys(manager.commands), ['first', 'base', 'dependent', 'later'])
  assert.equal(manager.keymap['Mod-X'], 'first')
  assert.ok([manager.commands, manager.inputRules, manager.keymap].every(Object.isFrozen))
  session.apply(planDocumentEdit(source.reader, manager.commands.first))
  assert.equal(source.reader.getText('p', 'body')?.plainText(), 'first')
  for (const rule of manager.inputRules) assert.equal(rule(source.reader, point, 'a'), undefined)
  assert.deepEqual(trace.splice(0), ['first:p:a:1', 'base:p:a:1', 'dependent:p:a:1', 'later:p:a:1'])
  manager.destroy()
  manager.destroy()
  assert.deepEqual(trace, ['-later', '-dependent', '-base', '-first'])
  assert.throws(() => manager.mount(view('late')), /已关闭/)
})

test('setup、初始化和命令冲突失败逆序回收，外部会话仍可使用', t => {
  const { source, session } = document(t)
  let notifications = 0
  const trace: string[] = []
  const a: EditorPlugin = {
    key: 'a', setup(context) {
      context.subscribeState(() => notifications++)
      return { commands: { insert: () => [] }, destroy() { trace.push('a') } }
    },
  }
  for (const phase of ['setup', 'init', 'commands']) {
    const b: EditorPlugin = {
      key: 'b', setup(context) {
        context.subscribeState(() => notifications++)
        if (phase === 'setup') throw new Error('setup failed')
        return {
          state: {
            init() { if (phase === 'init') throw new Error('init failed'); return 0 },
            apply: () => 1,
          },
          commands: { insert: () => [] },
          destroy() { trace.push('b'); throw new Error('destroy failed') },
        }
      },
    }
    assert.throws(() => new PluginManager([a, b], source), phase === 'commands' ? /重复插件命令/ : new RegExp(phase + ' failed'))
    assert.deepEqual(trace.splice(0), phase === 'setup' ? ['a'] : ['b', 'a'])
    session.execute([])
    assert.equal(notifications, 0)
  }
})

test('同一插件定义在两个实例中各自初始化，先推进所有状态再通知，单个观察失败不影响其余插件', t => {
  const a = document(t)
  const b = document(t)
  const seen: number[] = []
  const errors: unknown[] = []
  const failed = new Error('apply failed')
  const observer = new Error('observer failed')
  const broken: EditorPlugin<number> = {
    key: 'broken', setup(context) {
      assert.ok(Object.isFrozen(context))
      assert.equal('execute' in context.reader, false)
      return {
        state: { init: () => -1, apply() { throw failed } },
        onCommit() { seen.push(context.getState<number>('count')!); throw observer },
      }
    },
  }
  const counter: EditorPlugin<number> = {
    key: 'count', setup(context) {
      return {
        state: { init: () => 0, apply: (_, value) => value + 1 },
        onCommit(commit) { seen.push(context.reader.revision, commit.localRevision) },
      }
    },
  }
  const m1 = new PluginManager([broken, counter], a.source, error => { errors.push(error); throw new Error('report failed') })
  const m2 = new PluginManager([broken, counter], b.source)
  t.after(() => { m1.destroy(); m2.destroy() })
  a.engine.subscribe(commit => m1.commit(commit))
  b.engine.subscribe(commit => m2.commit(commit))
  a.session.execute([])
  a.engine.execute([], { origin: 'remote' })
  assert.deepEqual(errors, [failed, observer, failed, observer])
  assert.deepEqual(seen.splice(0), [1, 1, 1, 2, 2, 2])
  assert.equal(m1.getState('broken'), -1)
  assert.equal(m1.getState('count'), 2)
  assert.equal(m2.getState('count'), 0)
  b.session.execute([])
  assert.equal(m2.getState('count'), 1)
  assert.equal(m1.getState('count'), 2)
})

test('视图分别挂载，挂载失败只清理当前视图，编辑器销毁先卸载剩余视图再退订和销毁插件', t => {
  const { source, session } = document(t)
  const trace: string[] = []
  const errors: unknown[] = []
  let context: PluginContext | undefined
  const listener = () => trace.push('state')
  const plugin = (key: string): EditorPlugin => ({
    key, setup(ctx) {
      context = ctx
      const unsubscribe = ctx.subscribeState(listener)
      if (key === 'c') { unsubscribe(); unsubscribe() }
      return {
        mount({ kind }) {
          if (key === 'c' && kind === 'bad') throw new Error('bad mount')
          return () => {
            trace.push(kind + key)
            if (key === 'b') throw new Error('cleanup failed')
          }
        },
        destroy: () => trace.push(key),
      }
    },
  })
  const manager = new PluginManager(['a', 'b', 'c'].map(plugin), source, error => errors.push(error))
  const detach = manager.mount(view('1'))
  const last = manager.mount(view('2'))
  assert.throws(() => manager.mount(view('bad')), /bad mount/)
  assert.deepEqual(trace.splice(0), ['badb', 'bada'])
  detach()
  detach()
  assert.deepEqual(trace.splice(0), ['1c', '1b', '1a'])
  session.execute([])
  assert.deepEqual(trace.splice(0), ['state', 'state'])
  manager.destroy()
  last()
  session.execute([])
  assert.deepEqual(trace, ['2c', '2b', '2a', 'c', 'b', 'a'])
  assert.equal(errors.length, 3)
  assert.throws(() => context?.subscribeState(listener), /已关闭/)
})

test('插件会话状态观察失败通过管理器上报，不依赖宿主的错误处理', t => {
  const { session, source } = document(t)
  const failure = new Error('state observer')
  const errors: unknown[] = []
  const seen: number[] = []
  const manager = new PluginManager([{
    key: 'observer',
    setup(context) {
      context.subscribeState(() => { throw failure })
      context.subscribeState(state => seen.push(state.localRevision))
      return {}
    },
  }], source, error => errors.push(error))
  t.after(() => manager.destroy())
  session.execute([])
  assert.deepEqual(seen, [1])
  assert.deepEqual(errors, [failure])
})
