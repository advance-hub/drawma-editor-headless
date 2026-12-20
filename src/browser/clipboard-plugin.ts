import type { EditorPlugin, EditorViewContext } from '../editor/plugins.ts'
import type { ClipboardController } from './clipboard-controller.ts'

/** 低层入口默认安装这些控制器，宿主插件不能绕开已有的选区与隐私检查。 */
export function bindClipboardEvents(host: HTMLElement, controller: ClipboardController,
  listen: (host: EventTarget, name: string, listener: EventListener) => void) {
  listen(host, 'copy', controller.copy as EventListener)
  listen(host, 'cut', controller.cut as EventListener)
  listen(host, 'paste', controller.paste as EventListener)
}

export interface ClipboardPluginOptions {
  /** 返回 false 取消对应的原生操作。未处理的事件交给浏览器运行时。 */
  handle(event: ClipboardEvent | InputEvent, view: EditorViewContext): boolean | void
  onError?(error: unknown): void
}

/** 各视图单独挂载拦截器，移除时不影响其他视图和底层传输器。 */
export function BrowserClipboardPlugin(options: ClipboardPluginOptions): EditorPlugin {
  return {
    key: 'clipboard',
    setup: () => ({
      mount(view) {
        const { host } = view
        if (view.kind !== 'dom' || !host || typeof host !== 'object' || !('ownerDocument' in host)) return
        const element = host as HTMLElement
        const handler = (event: ClipboardEvent | InputEvent) => {
          if (event.defaultPrevented || !event.cancelable || (view.readOnly && event.type !== 'copy')) return
          if ('inputType' in event && !['insertFromPaste', 'insertFromPasteAsQuotation', 'deleteByCut'].includes(event.inputType)) return
          const target = event.target as HTMLElement | null
          if (target?.closest?.('[data-drawma-embed], [data-drawma-task]')) return
          try {
            if (options.handle(event, view) === false) event.preventDefault()
          } catch (error) {
            event.preventDefault()
            options.onError?.(error)
          }
        }
        const names = ['copy', 'cut', 'paste', 'beforeinput'] as const
        for (const name of names) element.addEventListener(name, handler, true)
        return () => { for (const name of names) element.removeEventListener(name, handler, true) }
      },
    }),
  }
}
