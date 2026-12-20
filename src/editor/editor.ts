import { planDocumentEdit, type EditPlan } from '../commands.ts'
import {
  defaultSchema, DocumentEngine, DocumentError, type Commit, type DocumentEngineOptions, type DocumentReader,
  type DocumentSnapshot, type JsonValue, type Operation, type Point, type SchemaRegistry,
} from '../core/index.ts'
import { DocumentExtensionRegistry, type EditorExtension, type ExtensionRelease } from '../extensions.ts'
import type { HistoryResult } from '../history/index.ts'
import { DocumentSession, type DocumentSessionOptions, type DocumentSessionState, type SessionEditOptions } from '../session.ts'
import { commandPlans } from './commands.ts'
import { PluginManager, type EditorPlugin, type EditorViewContext } from './plugins.ts'

export interface EditorPreset {
  readonly extensions?: readonly EditorExtension[]
  readonly plugins?: readonly EditorPlugin[]
}

/** 保存系统已有的表格、行内原子和文本槽合同，不产生新的发布身份。 */
export const StandardKit = Object.freeze({ schema: defaultSchema, extensions: Object.freeze([]) })

export type HistoryPluginState = Pick<DocumentSessionState, 'canUndo' | 'canRedo' | 'undoConflict' | 'redoConflict'>
const history = Object.freeze<EditorPlugin<HistoryPluginState>>({
  key: 'history',
  setup(context) {
    // 提交通知早于会话更新撤销栈，按需读取最新状态，避免对外暴露过期的布尔值。
    const status = Object.freeze({
      get canUndo() { return context.getSessionState().canUndo },
      get canRedo() { return context.getSessionState().canRedo },
      get undoConflict() { return context.getSessionState().undoConflict },
      get redoConflict() { return context.getSessionState().redoConflict },
    })
    return { sessionHistory: true, state: { init: () => status, apply: () => status } }
  },
})

/** 撤销与重做由同一个会话执行，避免在插件中再次记录事务。 */
export function HistoryPlugin(): EditorPlugin<HistoryPluginState> { return history }

interface Configuration {
  readonly presets?: readonly EditorPreset[]
  readonly plugins?: readonly EditorPlugin[]
  readonly onError?: (error: unknown) => void
  readonly readOnly?: boolean
}

export type EditorOptions = Configuration & ({
  readonly document: DocumentSnapshot | ((schema: SchemaRegistry) => DocumentSnapshot)
  readonly extensions?: readonly (EditorExtension | typeof StandardKit)[]
  readonly release?: ExtensionRelease
  readonly engineOptions?: Omit<DocumentEngineOptions, 'schema'>
  readonly sessionOptions?: DocumentSessionOptions
  readonly session?: never
  readonly registry?: never
} | {
  /** 借用会话时不接管释放。宿主切换引擎后必须重新创建编辑器。 */
  readonly session: DocumentSession
  readonly registry?: DocumentExtensionRegistry
  readonly document?: never
  readonly extensions?: never
  readonly release?: never
})

type CommandResult = Commit | HistoryResult
type Command = (input?: JsonValue) => CommandResult
export type EditorCommands = Readonly<Record<string, Command>>
export interface EditorView {
  readonly readOnly: boolean
  readonly destroyed: boolean
  destroy(): void
}

export interface Editor {
  readonly reader: DocumentReader
  readonly registry?: DocumentExtensionRegistry
  readonly commands: EditorCommands
  readonly readOnly: boolean
  readonly destroyed: boolean
  readonly keymap: Readonly<Record<string, string>>
  plan(name: string, input?: JsonValue): EditPlan
  planInput(point: Point, text: string): EditPlan | undefined
  apply(plan: EditPlan, options?: Pick<SessionEditOptions, 'group' | 'selectionBefore' | 'selectionAfter'>): Commit
  dispatch(name: string, input?: JsonValue): CommandResult
  getPluginState<T>(key: string): T | undefined
  getState(): DocumentSessionState
  subscribeState(listener: (state: DocumentSessionState) => void): () => void
  mount(view: Omit<EditorViewContext, 'dispatch'>, release: () => void): EditorView
  destroy(): void
}

interface Resources {
  readonly session: DocumentSession
  readonly registry?: DocumentExtensionRegistry
  readonly engine?: DocumentEngine
}

async function acquire(options: EditorOptions, extensions: EditorExtension[]): Promise<Resources> {
  if (options.session) {
    if (extensions.length || options.extensions || options.release || options.document) {
      throw new DocumentError('schema', '外部会话只能使用已装配的文档合同')
    }
    const { registry, session } = options
    if (registry && registry.schema !== session.reader.schema) throw new DocumentError('schema', '外部会话与扩展注册表不匹配')
    return { session, registry }
  }
  let standard = false
  for (const item of options.extensions ?? []) {
    if ('contractVersion' in item) extensions.push(item)
    else if (item !== StandardKit || standard) throw new DocumentError('schema', '无效或重复的标准预设')
    else standard = true
  }
  if (extensions.length && !options.release) throw new DocumentError('schema', '自定义块需要独立的发布标识')
  const registry = options.release ? await DocumentExtensionRegistry.create(extensions, options.release) : undefined
  const schema = registry?.schema ?? defaultSchema
  const source = typeof options.document === 'function' ? options.document(schema) : options.document
  const engine = new DocumentEngine(source, { ...options.engineOptions, schema })
  try {
    const session = DocumentSession.local(engine, options.sessionOptions)
    return { engine, session, registry }
  } catch (error) {
    engine.dispose()
    throw error
  }
}

/** 视图适配只得到已经绑定到当前实例和世代的写入能力。 */
interface EditorBinding {
  supports: DocumentSession['supportsEdit']
  history?: (action: 'undo' | 'redo') => HistoryResult
}
const bindings = new WeakMap<Editor, EditorBinding>()
export function editorBinding(editor: Editor): EditorBinding {
  const binding = bindings.get(editor)
  if (!binding) throw new DocumentError('lifecycle', '编辑器已关闭或尚未初始化')
  return binding
}

export async function createEditor(options: EditorOptions): Promise<Editor> {
  const { presets = [], onError, readOnly = false } = options
  const definitions = [...presets.flatMap(preset => preset.plugins ?? []), ...options.plugins ?? []]
  const { session, registry, engine } = await acquire(options, presets.flatMap(preset => preset.extensions ?? []))
  const cleanups = new Set<() => void>()
  const release = (dispose: () => void) => {
    try { dispose() }
    catch (error) {
      try { onError?.(error) } catch { /* 上报不能阻止后续释放。 */ }
    }
  }
  let destroyed = false
  let busy = false
  if (engine) {
    cleanups.add(() => engine.dispose())
    cleanups.add(() => session.dispose())
  }
  function destroy() {
    if (destroyed) return
    if (busy) throw new DocumentError('lifecycle', '请在当前编辑完成后再关闭编辑器')
    destroyed = true
    for (const cleanup of [...cleanups].reverse()) release(cleanup)
    cleanups.clear()
  }
  try {
    const reader = session.reader
    function check() {
      if (destroyed || session.reader !== reader) throw new DocumentError('lifecycle', '编辑器已关闭或会话已更换文档')
    }
    function run<T>(fn: () => T): T {
      check()
      if (busy) throw new DocumentError('lifecycle', '编辑器正在处理其他操作')
      busy = true
      try { return fn() } finally { busy = false }
    }
    function write<T>(fn: () => T): T {
      if (readOnly) throw new DocumentError('lifecycle', '编辑器为只读')
      return run(fn)
    }
    const getState = () => { check(); return session.getState() }
    const subscribeState = (listener: (state: DocumentSessionState) => void) => {
      check()
      const stop = session.subscribeState(state => listener(state))
      const unsubscribe = () => { if (cleanups.delete(unsubscribe)) stop() }
      cleanups.add(unsubscribe)
      return unsubscribe
    }
    const plugins = new PluginManager(definitions, { reader, getSessionState: getState, subscribeState }, onError)
    cleanups.add(() => plugins.destroy())
    const withHistory = plugins.sessionHistory
    const plans = commandPlans(reader, registry, plugins, withHistory)
    const commands: Record<string, Command> = Object.create(null)
    function plan(name: string, input?: JsonValue): EditPlan {
      const resolve = plans.get(name)
      if (!resolve) throw new DocumentError('schema', '未注册的编辑命令 ' + name)
      return run(() => resolve(input))
    }
    function supported(op: Operation): boolean {
      if (op.kind === 'text.move') return session.supportsEdit('moveText')
      if (op.kind !== 'block.retype') return true
      for (const type of [op.expectedType, op.type]) {
        if (type === 'list-item' && !session.supportsEdit('retypeListItem')) return false
        if (type === 'code' && !session.supportsEdit('retypeCode')) return false
        if (type === 'quote' && !session.supportsEdit('retypeQuote')) return false
        if (type === 'heading' && !session.supportsEdit('retypeBlock')) return false
      }
      return true
    }
    const apply: Editor['apply'] = (edit, config) => write(() => {
      if (!engine && !edit.ops.every(supported)) throw new DocumentError('schema', '宿主不支持该编辑操作')
      return session.apply(edit, config)
    })
    for (const name of plans.keys()) commands[name] = input => apply(plan(name, input))
    const navigate = (action: 'undo' | 'redo') => write(() => session[action](reader.engineGeneration))
    if (withHistory) {
      commands.undo = () => navigate('undo')
      commands.redo = () => navigate('redo')
    }
    function dispatch(name: string, input?: JsonValue) {
      if (!Object.hasOwn(commands, name)) throw new DocumentError('schema', '未注册的编辑命令 ' + name)
      return commands[name](input)
    }
    cleanups.add(reader.subscribe(commit => plugins.commit(commit)))
    const editor: Editor = {
      reader, registry, readOnly, commands: Object.freeze(commands), keymap: plugins.keymap,
      get destroyed() { return destroyed },
      getState, subscribeState, plan, dispatch, apply, destroy,
      getPluginState<T>(key: string) { check(); return plugins.getState<T>(key) },
      planInput(point, text) {
        if (!plugins.inputRules.length) { check(); return }
        return run(() => {
          const cursor = Object.freeze({ ...point })
          const edit = planDocumentEdit(reader, view => {
            for (const rule of plugins.inputRules) {
              const ops = rule(view, cursor, text)
              if (ops !== undefined) return ops
            }
            return []
          })
          return edit.ops.length && (engine || edit.ops.every(supported)) ? edit : undefined
        })
      },
      mount(view, dispose) {
        return run(() => {
          let closed = true
          const locked = readOnly || view.readOnly
          const context = Object.freeze({
            kind: view.kind, host: view.host, readOnly: locked,
            dispatch(name: string, input?: JsonValue) {
              if (closed || locked) throw new DocumentError('lifecycle', '视图已卸载或只读')
              return dispatch(name, input)
            },
          })
          let unmount: () => void
          try { unmount = plugins.mount(context) }
          catch (error) { release(dispose); throw error }
          // 所有插件挂载成功后再开放写入，失败回滚时被保留的 dispatch 永远失效。
          closed = false
          function close() {
            if (closed) return
            closed = true
            cleanups.delete(close)
            release(unmount)
            release(dispose)
          }
          cleanups.add(close)
          return Object.freeze({ readOnly: locked, get destroyed() { return closed }, destroy: close })
        })
      },
    }
    bindings.set(editor, { supports: capability => { check(); return session.supportsEdit(capability) },
      history: withHistory ? navigate : undefined })
    cleanups.add(() => bindings.delete(editor))
    return Object.freeze(editor)
  } catch (error) {
    destroy()
    throw error
  }
}
