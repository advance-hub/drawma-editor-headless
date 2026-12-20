import { captureEditBase } from '../commands.ts'
import type { Atom } from '../core/index.ts'
import { editorBinding, type Editor, type EditorView } from '../editor/editor.ts'
import { BlockExtensionRegistry } from './block-extension.ts'
import { createEditorRuntime, type EditorRuntime } from './editor-runtime.ts'
import { pluginInput } from './plugin-input.ts'
import type { BrowserRuntimeOptions } from './runtime-configuration.ts'

export type AtomView = (context: {
  readonly host: HTMLElement
  readonly atom: Atom
  readonly readOnly: boolean
}) => void

export interface DOMTheme {
  readonly className?: string
  readonly variables?: Readonly<Record<`--${string}`, string>>
}

export interface DOMEditorOptions {
  readonly host: HTMLElement
  readonly readOnly?: boolean
  readonly nodeViews?: BrowserRuntimeOptions['nodeViews']
  readonly atomViews?: Readonly<Record<string, AtomView>>
  readonly theme?: DOMTheme
  /** 写入、重做和能力协商固定绑定到创建编辑器的会话。 */
  readonly browser?: Omit<BrowserRuntimeOptions, 'readOnly' | 'nodeViews' | 'nodeViewEditor' | 'extensions' |
    'input' | 'execute' | 'undo' | 'redo' | 'canRetypeBlock' | 'canRetypeCode' | 'canRetypeQuote' | 'canRetypeListItem' | 'canMoveText'>
}

export interface DOMEditorView extends EditorView {
  readonly runtime: Omit<EditorRuntime, 'dispose' | 'updateOptions'>
}

function applyTheme(host: HTMLElement, theme?: DOMTheme): () => void {
  const restore: (() => void)[] = []
  const undo = () => { while (restore.length) restore.pop()!() }
  try {
    const className = theme?.className?.trim()
    if (className) {
      const hadClass = host.hasAttribute('class')
      const added = className.split(/\s+/).filter(name => !host.classList.contains(name))
      host.classList.add(...added)
      restore.push(() => {
        host.classList.remove(...added)
        if (!hadClass && !host.className) host.removeAttribute('class')
      })
    }
    const style = host.style
    const hadStyle = host.hasAttribute('style')
    if (!hadStyle) restore.push(() => { if (!style.length) host.removeAttribute('style') })
    for (const [key, value] of Object.entries(theme?.variables ?? {})) {
      if (!key.startsWith('--') || key.length < 3) throw new Error('主题只能设置 CSS 自定义属性')
      const previous = style.getPropertyValue(key)
      const priority = style.getPropertyPriority(key)
      restore.push(() => style.setProperty(key, previous, priority))
      style.setProperty(key, value)
    }
    return undo
  } catch (error) {
    undo()
    throw error
  }
}

export function mountDOMEditor(editor: Editor, options: DOMEditorOptions): DOMEditorView {
  const { host, browser, nodeViews } = options
  const { supports, history } = editorBinding(editor)
  const readOnly = editor.readOnly || !!options.readOnly
  const atoms = Object.freeze({ ...options.atomViews })
  const extensions = editor.registry && new BlockExtensionRegistry(editor.registry, {})
  const undo = applyTheme(host, options.theme)
  let runtime: EditorRuntime | undefined
  let released = false
  const dispose = () => {
    if (released) return
    released = true
    try { runtime?.dispose() } finally { undo() }
  }
  try {
    runtime = createEditorRuntime(editor.reader, host, {
      ...browser, readOnly, extensions, nodeViews, nodeViewEditor: readOnly ? undefined : editor,
      adapters: {
        ...browser?.adapters,
        decorateAtom(element, atom) {
          if (Object.hasOwn(atoms, atom.atomType)) atoms[atom.atomType]({ host: element, atom, readOnly })
          else browser?.adapters?.decorateAtom?.(element, atom)
        },
      },
      input: readOnly ? undefined : pluginInput(editor),
      execute: readOnly ? undefined : (ops, edit) => editor.apply({ ...captureEditBase(editor.reader), ops }, edit),
      undo: history && !readOnly ? () => history('undo') : undefined,
      redo: history && !readOnly ? () => history('redo') : undefined,
      canRetypeBlock: () => supports('retypeBlock'), canRetypeCode: () => supports('retypeCode'),
      canRetypeQuote: () => supports('retypeQuote'), canRetypeListItem: () => supports('retypeListItem'),
      canMoveText: () => supports('moveText'),
    })
    const view = editor.mount({ kind: 'dom', host, readOnly }, dispose)
    return Object.freeze({ runtime, readOnly, get destroyed() { return view.destroyed }, destroy: view.destroy })
  } catch (error) {
    dispose()
    throw error
  }
}
