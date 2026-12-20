import type { Editor } from '../editor/editor.ts'
import type { LogicalSelection } from './editing.ts'

/** 只在控制器通过组合输入、原生多选、只读和节点事件检查后调用。 */
export interface PluginInput {
  key(event: KeyboardEvent, mod: boolean, selection: LogicalSelection, history: (action: 'undo' | 'redo') => void): boolean
  text(selection: LogicalSelection, text: string): boolean
}

export function pluginInput(editor: Editor): PluginInput {
  return {
    key(event, mod, selection, history) {
      const key = event.key
      // 保留剪贴板、原生全选和会话历史的特殊处理路径。
      if (event.repeat || (mod ? !/^[a-z]$/i.test(key) || /^[acvxyz]$/i.test(key)
        : event.ctrlKey || event.metaKey || !/^F(?:[1-9]|1[0-2])$/.test(key))) return false
      const shortcut = (mod ? 'Mod+' : '') + (event.shiftKey ? 'Shift+' : '') + key.toUpperCase()
      const name = editor.keymap[shortcut]
      if (!name) return false
      event.preventDefault()
      if (name === 'undo' || name === 'redo') history(name)
      else editor.apply(editor.plan(name, { ...selection.focus }), { selectionBefore: selection })
      return true
    },
    text(selection, text) {
      const plan = editor.planInput(selection.focus, text)
      if (!plan) return false
      editor.apply(plan, { selectionBefore: selection })
      return true
    },
  }
}
