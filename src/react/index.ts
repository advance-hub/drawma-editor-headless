import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import type { DocumentReader } from '../core/index.ts'
import type { Computed } from '../reactive/index.ts'
import { DocumentSession } from '../session.ts'
import type { Editor } from '../editor/editor.ts'
import { mountDOMEditor, type DOMEditorOptions } from '../browser/mount-dom-editor.ts'
import { createEditorRuntime, type BrowserRuntimeOptions, type BrowserViewportOptions, type EditorRuntime } from '../browser/runtime.ts'

export function useDocumentValue<T>(value: Computed<T>, getServerSnapshot?: () => T): T {
  return useSyncExternalStore(value.subscribe, value.get, getServerSnapshot)
}

/** React 19 回调 ref 负责单个视图的生命周期。编辑器和会话仍由调用者持有。 */
export function useEditorView(editor: Editor, options: Omit<DOMEditorOptions, 'host'> = {}) {
  const { readOnly, theme, nodeViews, atomViews, browser } = options
  return useCallback((host: HTMLDivElement | null) => {
    if (!host) return
    const view = mountDOMEditor(editor, { host, readOnly, theme, nodeViews, atomViews, browser })
    return () => view.destroy()
  }, [editor, readOnly, theme, nodeViews, atomViews, browser])
}

interface MountedEditor {
  readonly runtime: EditorRuntime
  readonly mount: typeof createEditorRuntime
  readonly source: DocumentReader | DocumentSession
  readonly reader: DocumentReader
  readonly viewport?: BrowserViewportOptions
  readonly renderers?: BrowserRuntimeOptions['renderers']
  readonly nodeViews?: BrowserRuntimeOptions['nodeViews']
  readonly nodeViewEditor?: BrowserRuntimeOptions['nodeViewEditor']
  readonly input?: BrowserRuntimeOptions['input']
  readonly extensions?: BrowserRuntimeOptions['extensions']
  readonly adapters?: BrowserRuntimeOptions['adapters']
  readonly clipboardBlock?: BrowserRuntimeOptions['clipboardBlock']
  readonly renderInlineFormula?: BrowserRuntimeOptions['renderInlineFormula']
}

// 宿主可复用自己的原生挂载入口，在拿到真实容器之后按实例初始化适配器。
export function useDrawmaEditor(source: DocumentReader | DocumentSession, options: BrowserRuntimeOptions,
  mount: typeof createEditorRuntime = createEditorRuntime) {
  const container = useRef<HTMLDivElement>(null)
  const mounted = useRef<MountedEditor>(undefined)
  const session = source instanceof DocumentSession ? source : undefined
  const subscribe = useCallback((notify: () => void) => session?.subscribe(notify) ?? (() => {}), [session])
  const read = useCallback(() => source instanceof DocumentSession ? source.reader : source, [source])
  const reader = useSyncExternalStore(subscribe, read, read)

  // 每次提交后读取真实 host，只在所有权、引擎实例或结构配置变化时重建正文。
  useLayoutEffect(() => {
    const host = container.current
    const { viewport, renderers, nodeViews, nodeViewEditor, input, extensions, adapters, clipboardBlock, renderInlineFormula } = options
    const generation = reader.engineGeneration
    const runtimeOptions = session ? {
      ...options, execute: (ops, edit) => session.execute(ops, { ...edit, expectedEngineGeneration: generation }),
      canRetypeBlock: options.canRetypeBlock ?? (() => session.supportsEdit('retypeBlock')),
      canRetypeCode: options.canRetypeCode ?? (() => session.supportsEdit('retypeCode')),
      canRetypeQuote: options.canRetypeQuote ?? (() => session.supportsEdit('retypeQuote')),
      canRetypeListItem: options.canRetypeListItem ?? (() => session.supportsEdit('retypeListItem')),
      canMoveText: options.canMoveText ?? (() => session.supportsEdit('moveText')),
      undo: () => session.undo(generation), redo: () => session.redo(generation),
    } satisfies BrowserRuntimeOptions : options
    const active = mounted.current
    if (active && mount === active.mount && host === active.runtime.host && source === active.source && reader === active.reader &&
      active.renderers === renderers && active.extensions === extensions &&
      active.nodeViews === nodeViews && active.nodeViewEditor === nodeViewEditor && active.input === input &&
      active.adapters === adapters && active.clipboardBlock === clipboardBlock &&
      active.renderInlineFormula === renderInlineFormula &&
      active.viewport?.element === viewport?.element && active.viewport?.shouldVirtualize === viewport?.shouldVirtualize &&
      active.viewport?.overscan === viewport?.overscan && active.viewport?.estimateHeight === viewport?.estimateHeight) {
      active.runtime.updateOptions(runtimeOptions)
      return
    }
    mounted.current = undefined
    active?.runtime.dispose()
    if (host) mounted.current = {
      runtime: mount(reader, host, runtimeOptions), mount, source, reader,
      viewport, renderers, nodeViews, nodeViewEditor, input, extensions, adapters, clipboardBlock, renderInlineFormula,
    }
  })
  useLayoutEffect(() => () => {
    const active = mounted.current
    mounted.current = undefined
    active?.runtime.dispose()
  }, [])
  return container
}
