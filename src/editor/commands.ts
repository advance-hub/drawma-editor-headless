import { planDocumentEdit, type EditPlan } from '../commands.ts'
import { DocumentError, type DocumentReader, type JsonValue } from '../core/index.ts'
import type { DocumentExtensionRegistry } from '../extensions.ts'
import type { PluginManager } from './plugins.ts'

type Planner = (input?: JsonValue) => EditPlan

/** 扩展命令带块类型前缀，避免不同块的同名动作覆盖彼此。历史不生成编辑计划。 */
export function commandPlans(reader: DocumentReader, registry: DocumentExtensionRegistry | undefined, plugins: PluginManager,
  history: boolean) {
  const plans = new Map<string, Planner>()
  function register(name: string, plan: Planner) {
    if (!name || ['__proto__', 'prototype', 'constructor', 'undo', 'redo'].includes(name) || plans.has(name)) {
      throw new DocumentError('schema', '重复或保留的编辑命令 ' + name)
    }
    plans.set(name, plan)
  }
  for (const [name, resolve] of Object.entries(plugins.commands)) {
    register(name, input => planDocumentEdit(reader, view => resolve(view, input)))
  }
  if (registry) {
    for (const [type, command] of registry.commandNames()) {
      register(type + '.' + command, input => {
        if (!input || typeof input !== 'object' || !('blockId' in input) || typeof input.blockId !== 'string' ||
            reader.getBlock(input.blockId)?.type !== type) {
          throw new DocumentError('schema', '命令需要匹配的目标区块 ' + type)
        }
        return registry.plan(reader, input.blockId, command, input.input)
      })
    }
  }
  for (const name of Object.values(plugins.keymap)) {
    if (!plans.has(name) && !(history && (name === 'undo' || name === 'redo'))) {
      throw new DocumentError('schema', '快捷键指向未知命令 ' + name)
    }
  }
  return plans
}
