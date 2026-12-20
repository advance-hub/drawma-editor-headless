import type { DocumentReader, JsonValue, Mark, Run } from '../core/index.ts'
import type { BlockExtensionRegistry } from './block-extension.ts'
import type { EditPlan } from '../commands.ts'
import { autoLinkBefore } from './auto-link.ts'
import { blockShortcut } from './block-shortcut.ts'
import { fenceShortcut } from './fence-shortcut.ts'
import { inlineShortcut } from './inline-shortcut.ts'
import { textShortcut } from './text-shortcut.ts'
import type { BrowserRuntimeAdapters } from './runtime-configuration.ts'
import { replaceSelection, type BrowserEdit, type LogicalSelection, type SelectionEdit } from './editing.ts'
import { indentCode } from './code-editing.ts'
import { changeListDepth, moveListItems, setListNumbering, toggleList, type ListStyle } from './list-editing.ts'
import { listTransfer } from './list-transfer.ts'
import type { NumberingStyle } from '../list-numbering.ts'
import type { HistorySelection } from '../history/index.ts'
import type { BlockFormat } from './formatting.ts'

const marks = new Map([
  ['formatBold', 'bold'], ['formatItalic', 'italic'], ['formatUnderline', 'underline'], ['formatStrikeThrough', 'strike'],
  ['formatSuperscript', 'superscript'], ['formatSubscript', 'subscript'],
])
const alignments = new Map<string, Extract<BlockFormat, { type: 'align' }>['align']>([
  ['formatJustifyLeft', 'left'], ['formatJustifyCenter', 'center'], ['formatJustifyRight', 'right'], ['formatJustifyFull', 'justify'],
])

export function formatIntent(type: string) {
  if (type === 'insertOrderedList' || type === 'insertUnorderedList') return { kind: 'list', ordered: type === 'insertOrderedList' } as const
  if (type === 'formatRemove') return { kind: 'clear' } as const
  const align = alignments.get(type)
  if (align) return { kind: 'align', align } as const
  const mark = marks.get(type)
  if (mark) return { kind: 'mark', mark } as const
}

export type SelectionCommand =
  | { type: 'toggleList'; style: ListStyle }
  | { type: 'setListNumbering'; value: NumberingStyle | number }
  | { type: 'moveListItems' | 'changeListDepth' | 'indentCode'; direction: -1 | 1 }

const invalidated = Symbol()

interface RouterOptions {
  containerShortcut?: BrowserRuntimeAdapters['containerShortcut']
  extensions?: BlockExtensionRegistry
  newId(): string
  canRetype(type: 'heading' | 'quote' | 'code'): boolean
  canMoveText(): boolean
  canRetypeListItem(): boolean
  textWithMarks(selection: LogicalSelection, text: string): Run
}

/** 输入法、原生范围与多选由宿主判定。路由只规划命令，不写入引擎或 DOM。 */
export class CommandRouter {
  readonly #engine: DocumentReader
  readonly #options: RouterOptions

  constructor(engine: DocumentReader, options: RouterOptions) {
    if (options.extensions && options.extensions.schema !== engine.schema) throw new Error('扩展注册表与编辑器合同不匹配')
    this.#engine = engine
    this.#options = options
  }

  planSelection(selection: LogicalSelection, command: SelectionCommand, current: () => boolean): SelectionEdit | undefined {
    const engine = this.#engine
    switch (command.type) {
      case 'indentCode': return indentCode(engine, selection, command.direction)
      case 'moveListItems': return moveListItems(engine, selection, command.direction)
      case 'setListNumbering': return setListNumbering(engine, selection, command.value)
    }
    // 权限和标识均由宿主提供。回调可能同步删除目标块，必须在下一次读取前停止规划。
    const move = this.#options.canMoveText()
    if (!current()) return
    const retainId = this.#options.canRetypeListItem()
    if (!current()) return
    const transfer = listTransfer(engine, move, retainId)
    const newId = () => {
      const id = this.#options.newId()
      if (!current()) throw invalidated
      return id
    }
    try {
      return command.type === 'toggleList'
        ? toggleList(engine, selection, command.style, newId, transfer)
        : changeListDepth(engine, selection, command.direction, newId, transfer)
    } catch (error) {
      if (error !== invalidated) throw error
    }
  }

  extension(id: string, command: string, input?: JsonValue): EditPlan | undefined {
    return this.#options.extensions?.plan(this.#engine, id, command, input)
  }

  extensionKey(id: string, event: KeyboardEvent, mod: boolean): EditPlan | undefined {
    // 键名遵循 KeyboardEvent.key。保留原生输入、剪贴板、全选与撤销快捷键。
    const key = event.key
    if (event.repeat || (mod ? !/^[a-z]$/i.test(key) || /^[acvxyz]$/i.test(key)
      : event.ctrlKey || event.metaKey || !/^F(?:[1-9]|1[0-2])$/.test(key))) return
    const shortcut = (mod ? 'Mod+' : '') + (event.shiftKey ? 'Shift+' : '') + (mod ? key.toUpperCase() : key)
    return this.#options.extensions?.key(this.#engine, id, shortcut)
  }

  shortcut(selection: LogicalSelection, data: string, typingMarks?: readonly Mark[]): (BrowserEdit & { exitMark?: HistorySelection['exitMark'] }) | undefined {
    const { newId, canRetype, canMoveText, textWithMarks } = this.#options
    if (data === ' ' || data === '　') {
      if (!typingMarks?.some(mark => mark.type === 'code' || mark.type === 'link')) {
        const container = this.#options.containerShortcut?.(this.#engine, selection.focus, newId)
        if (container) return container
      }
      const block = blockShortcut(this.#engine, selection.focus, newId, canRetype, canMoveText, this.#options.canRetypeListItem)
      if (block) return block
      const link = autoLinkBefore(this.#engine, selection.focus)
      if (link) {
        const edit = replaceSelection(this.#engine, selection, [[textWithMarks(selection, data)]], newId)
        return { ...edit, operations: [link, ...edit.operations] }
      }
    }
    if (data.length === 1 && !typingMarks?.some(mark => mark.type === 'code' || mark.type === 'link')) {
      return fenceShortcut(this.#engine, selection.focus, data, newId, canRetype)
        ?? inlineShortcut(this.#engine, selection.focus, data)
        ?? textShortcut(this.#engine, selection.focus, data, typingMarks)
    }
  }
}
