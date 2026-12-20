import type { EditReader } from '../commands.ts'
import { DocumentError, type Commit, type DocumentReader, type JsonValue, type Operation, type Point } from '../core/index.ts'
import { assertArray, assertKey } from '../core/json.ts'
import type { DocumentSessionState } from '../session.ts'

/** 行为协议与文档合同、安装包版本独立演进。 */
export const PLUGIN_API_VERSION = 1

export interface PluginContext {
  readonly reader: DocumentReader
  getState<T>(key: string): T | undefined
  getSessionState(): DocumentSessionState
  subscribeState(listener: (state: DocumentSessionState) => void): () => void
}

export interface EditorViewContext {
  readonly kind: string
  readonly host: unknown
  readonly readOnly: boolean
  dispatch(name: string, input?: JsonValue): unknown
}

export type PluginCommand = (reader: EditReader, input?: JsonValue) => readonly Operation[]
/** 返回 undefined 交还宿主处理，否则规则需规划包含本次输入的整个编辑。 */
export type InputRule = (reader: EditReader, point: Point, text: string) => readonly Operation[] | undefined

export interface PluginRuntime<State = unknown> {
  /** 显式启用当前会话的两个历史命令，同一编辑器只能有一个提供者。 */
  readonly sessionHistory?: true
  readonly state?: {
    init(): State
    apply(commit: Commit, previous: State): State
  }
  readonly commands?: Readonly<Record<string, PluginCommand>>
  readonly keymap?: Readonly<Record<string, string>>
  readonly inputRules?: readonly InputRule[]
  onCommit?(commit: Commit): void
  mount?(view: EditorViewContext): void | (() => void)
  destroy?(): void
}

export interface EditorPlugin<State = unknown> {
  readonly key: string
  readonly apiVersion?: number
  readonly priority?: number
  readonly requires?: readonly string[]
  readonly conflicts?: readonly string[]
  setup(context: PluginContext): PluginRuntime<State>
}

interface PluginNode {
  readonly key: string
  readonly definition: EditorPlugin
  readonly priority: number
  readonly index: number
  readonly dependents: PluginNode[]
  waiting: number
}

// 先校验整个图，环或缺失依赖不能留下部分已启动的插件。
function orderPlugins(plugins: readonly EditorPlugin[]): PluginNode[] {
  const nodes = new Map<string, PluginNode>()
  for (const definition of plugins) {
    const { key, priority = 0, apiVersion = PLUGIN_API_VERSION } = definition
    assertKey(key, '插件标识')
    if (nodes.has(key)) throw new DocumentError('invalid-data', `重复插件 ${key}`)
    if (apiVersion !== PLUGIN_API_VERSION) throw new DocumentError('invalid-data', `插件 API 版本不兼容 ${key}`)
    if (!Number.isFinite(priority) || typeof definition.setup !== 'function') {
      throw new DocumentError('invalid-data', `非法插件定义 ${key}`)
    }
    nodes.set(key, { key, definition, priority, index: nodes.size, dependents: [], waiting: 0 })
  }
  const ready: PluginNode[] = []
  for (const node of nodes.values()) {
    const { requires = [], conflicts = [] } = node.definition
    assertArray(requires, '插件依赖')
    assertArray(conflicts, '插件冲突')
    for (const key of conflicts) {
      assertKey(key, '冲突插件标识')
      if (nodes.has(key)) throw new DocumentError('invalid-data', `插件 ${node.key} 与 ${key} 冲突`)
    }
    for (const key of new Set(requires)) {
      assertKey(key, '依赖插件标识')
      const dependency = nodes.get(key)
      if (!dependency) throw new DocumentError('invalid-data', `插件 ${node.key} 缺少依赖 ${key}`)
      dependency.dependents.push(node)
      node.waiting++
    }
    if (!node.waiting) ready.push(node)
  }
  const ordered: PluginNode[] = []
  // 只在当前可用的节点中比较优先级，同分使用声明顺序。
  const compare = (a: PluginNode, b: PluginNode) => a.priority - b.priority || b.index - a.index
  ready.sort(compare)
  while (ready.length) {
    const node = ready.pop()!
    ordered.push(node)
    const size = ready.length
    for (const next of node.dependents) {
      next.waiting--
      if (!next.waiting) ready.push(next)
    }
    if (size !== ready.length) ready.sort(compare)
  }
  if (ordered.length !== nodes.size) {
    const blocked = [...nodes.values()].filter(node => node.waiting).map(node => node.key)
    throw new DocumentError('invalid-data', `插件存在循环依赖，无法启动 ${blocked.join(', ')}`)
  }
  return ordered
}

interface Instance {
  readonly runtime: PluginRuntime
  value: unknown
}

/** 每个编辑器单独持有运行时、状态和视图资源。插件只能观察已发布的提交。 */
export class PluginManager {
  readonly sessionHistory: boolean
  readonly commands: Readonly<Record<string, PluginCommand>>
  readonly keymap: Readonly<Record<string, string>>
  readonly inputRules: readonly InputRule[]
  readonly #plugins = new Map<string, Instance>()
  readonly #unmounts = new Set<() => void>()
  readonly #subscriptions = new Set<() => void>()
  readonly #onError?: (error: unknown) => void
  #destroyed = false

  constructor(plugins: readonly EditorPlugin[], source: Omit<PluginContext, 'getState'>, onError?: (error: unknown) => void) {
    this.#onError = onError
    const commands: Record<string, PluginCommand> = Object.create(null)
    const keymap: Record<string, string> = Object.create(null)
    const inputRules: InputRule[] = []
    let sessionHistory = false
    const context: PluginContext = Object.freeze({
      reader: source.reader,
      getState: this.getState.bind(this),
      getSessionState: () => source.getSessionState(),
      subscribeState: (listener: (state: DocumentSessionState) => void) => {
        this.#assertOpen()
        // 同一回调可被不同插件复用。每次订阅拥有独立的取消句柄。
        const stop = source.subscribeState(state => {
          try { listener(state) }
          catch (error) { this.#report(error) }
        })
        const unsubscribe = () => { if (this.#subscriptions.delete(unsubscribe)) stop() }
        this.#subscriptions.add(unsubscribe)
        return unsubscribe
      },
    })
    try {
      for (const { key, definition } of orderPlugins(plugins)) {
        const runtime = definition.setup(context)
        if (!runtime || typeof runtime !== 'object' || 'then' in runtime) {
          throw new DocumentError('invalid-data', `插件 ${key} 必须同步返回运行时`)
        }
        // 先取得清理权，防止状态初始化或贡献项校验失败时泄露资源。
        const instance: Instance = { runtime, value: undefined }
        this.#plugins.set(key, instance)
        if (runtime.sessionHistory !== undefined) {
          if (runtime.sessionHistory !== true || sessionHistory) throw new DocumentError('schema', '非法或重复的会话历史提供者')
          sessionHistory = true
        }
        if (runtime.state && typeof runtime.state.apply !== 'function') {
          throw new DocumentError('invalid-data', `插件 ${key} 缺少状态更新函数`)
        }
        instance.value = runtime.state?.init()
        for (const [name, command] of Object.entries(runtime.commands ?? {})) {
          assertKey(name, '插件命令')
          if (typeof command !== 'function') throw new DocumentError('invalid-data', `非法插件命令 ${name}`)
          if (Object.hasOwn(commands, name)) throw new DocumentError('invalid-data', `重复插件命令 ${name}`)
          commands[name] = command
        }
        for (const [shortcut, name] of Object.entries(runtime.keymap ?? {})) {
          assertKey(shortcut, '快捷键')
          assertKey(name, '快捷键命令')
          if (!Object.hasOwn(keymap, shortcut)) keymap[shortcut] = name
        }
        const { inputRules: rules = [] } = runtime
        assertArray(rules, '输入规则')
        for (const rule of rules) {
          if (typeof rule !== 'function') throw new DocumentError('invalid-data', `插件 ${key} 输入规则非法`)
          inputRules.push(rule)
        }
      }
    } catch (error) {
      this.destroy()
      throw error
    }
    this.commands = Object.freeze(commands)
    this.keymap = Object.freeze(keymap)
    this.inputRules = Object.freeze(inputRules)
    this.sessionHistory = sessionHistory
  }

  getState<T>(key: string): T | undefined {
    return this.#plugins.get(key)?.value as T | undefined
  }

  commit(commit: Commit): void {
    this.#assertOpen()
    // 所有状态先推进，onCommit 才能读到同一提交的其他插件状态。
    for (const instance of this.#plugins.values()) {
      const { state } = instance.runtime
      if (!state) continue
      try { instance.value = state.apply(commit, instance.value) }
      catch (error) { this.#report(error) }
    }
    for (const { runtime } of this.#plugins.values()) {
      try { runtime.onCommit?.(commit) }
      catch (error) { this.#report(error) }
    }
  }

  mount(view: EditorViewContext): () => void {
    this.#assertOpen()
    const cleanups: (() => void)[] = []
    const unmount = () => {
      if (!this.#unmounts.delete(unmount)) return
      this.#release(cleanups)
    }
    try {
      for (const { runtime } of this.#plugins.values()) {
        const cleanup = runtime.mount?.(view)
        if (cleanup !== undefined) {
          if (typeof cleanup !== 'function') throw new DocumentError('invalid-data', '视图清理器必须是函数')
          cleanups.push(cleanup)
        }
        this.#assertOpen()
      }
    } catch (error) {
      this.#release(cleanups)
      throw error
    }
    this.#unmounts.add(unmount)
    return unmount
  }

  destroy(): void {
    if (this.#destroyed) return
    this.#destroyed = true
    this.#release([...this.#unmounts])
    this.#release([...this.#subscriptions])
    for (const { runtime } of [...this.#plugins.values()].reverse()) {
      try { runtime.destroy?.() }
      catch (error) { this.#report(error) }
    }
    this.#plugins.clear()
  }

  #assertOpen(): void {
    if (this.#destroyed) throw new DocumentError('lifecycle', '插件管理器已关闭')
  }

  #release(cleanups: (() => void)[]): void {
    while (cleanups.length) {
      try { cleanups.pop()!() }
      catch (error) { this.#report(error) }
    }
  }

  #report(error: unknown): void {
    try { this.#onError?.(error) }
    catch { /* 上报失败不得中断其他插件的通知或清理。 */ }
  }
}
