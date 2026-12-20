import type { AttrPatch, JsonObject, JsonValue } from './core/types.ts'

/** 仅供排版与格式命令使用，读视图和快照始终返回原始属性。 */
export interface BlockStyleAdapter {
  /** 返回最终展示值。未自定义的样式应沿用 attrs[name]。 */
  readonly read: (attrs: JsonObject, name: string) => JsonValue | undefined
  /** 清除格式时需要一并设置的属性。显式赋值优先于删除同名键。 */
  readonly reset?: (attrs: JsonObject, names: readonly string[]) => JsonObject | undefined
}

export function styleValue(attrs: JsonObject, name: string, adapter?: BlockStyleAdapter) {
  return adapter ? adapter.read(attrs, name) : attrs[name]
}

export function resetStyles(attrs: JsonObject, names: readonly string[], adapter?: BlockStyleAdapter): AttrPatch {
  const set = adapter?.reset?.(attrs, names)
  if (!set) return { unset: names }
  const unset = names.filter(name => !Object.hasOwn(set, name))
  return unset.length ? { set, unset } : { set }
}
