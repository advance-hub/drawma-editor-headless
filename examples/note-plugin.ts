// Copyright (c) 2026 Drawma Editor contributors · 禁止商用 · Noncommercial use only
// https://advance-hub.github.io/drawma-editor-headless/LICENSE.txt
import { DocumentError } from '@drawma/editor-headless'
import { PLUGIN_API_VERSION, type EditorPlugin } from '@drawma/editor-headless/editor'

export const NOTE_MAX_LENGTH = 120
export type NoteState = { readonly blocks: number }

/** 与 HistoryPlugin() 一起注册后，追加的段落可一步撤销和重做。 */
export function NotePlugin(options: { text: () => string; shortcut?: string }): EditorPlugin<NoteState> {
  return {
    key: 'notes',
    apiVersion: PLUGIN_API_VERSION,
    setup({ reader }) {
      // 只在首次追加时读取已有退役编号。之后从提交中补充，撤销后也不能复用编号。
      let retired: Set<string> | undefined
      let next = 1
      function nextId() {
        retired ??= new Set(reader.exportSnapshot().retiredIds?.filter(id => id.startsWith('note-')))
        while (reader.getBlock(`note-${next}`) || retired.has(`note-${next}`)) next++
        return `note-${next}`
      }

      // 统计所有顶层块。普通文本输入不改变计数，保留原状态对象。
      function count(previous?: NoteState): NoteState {
        const blocks = reader.getChildCount(reader.rootId)
        return previous?.blocks === blocks ? previous : Object.freeze({ blocks })
      }

      return {
        state: { init: count, apply: (_, previous) => count(previous) },
        keymap: { [options.shortcut ?? 'Mod+Shift+K']: 'appendNote' },
        commands: {
          appendNote(document) {
            const text = options.text().trim()
            if (!text || text.length > NOTE_MAX_LENGTH || !text.isWellFormed() || /[\r\n\u2028\u2029]/.test(text)) {
              throw new DocumentError('invalid-data', `请输入 1 至 ${NOTE_MAX_LENGTH} 个 UTF-16 码元的单行文本`)
            }
            return [{
              kind: 'block.insert', parent: document.rootId, before: null,
              record: { id: nextId(), type: 'paragraph', attrs: {} }, initialText: [{ text }],
            }]
          },
        },
        onCommit({ mapping }) {
          if (!retired) return
          for (const step of mapping.steps) {
            const id = step.kind === 'delete' ? step.id : step.kind === 'merge' ? step.from : undefined
            if (id?.startsWith('note-')) retired.add(id)
          }
        },
      }
    },
  }
}
