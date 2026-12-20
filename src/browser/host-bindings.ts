import { reportAttribute } from './block-projection.ts'
import type { ClipboardController } from './clipboard-controller.ts'
import { bindClipboardEvents } from './clipboard-plugin.ts'
import type { DragController } from './drag-controller.ts'
import type { InputController } from './input-controller.ts'
import type { KeyboardController } from './keyboard-controller.ts'
import type { SelectionController } from './selection-controller.ts'
import type { TableController } from './table-controller.ts'

const writingEvents = new Set(['beforeinput', 'cut', 'paste', 'drop'])

interface HostEvents {
  input: InputController
  keyboard: KeyboardController
  selections: SelectionController
  clipboard: ClipboardController
  drag: DragController
  table: TableController
}

/** 一次挂载独占宿主属性和原生监听。初始化中断也按相同顺序释放已取得的资源。 */
export class HostBindings {
  readonly #host: HTMLElement
  readonly #label: string | null
  readonly #paused: () => boolean
  readonly #stopEvent?: (event: Event) => boolean
  readonly #cleanup: Array<() => void> = []

  constructor(host: HTMLElement, paused: () => boolean, stopEvent?: (event: Event) => boolean) {
    this.#host = host
    this.#label = host.getAttribute('aria-label')
    this.#paused = paused
    this.#stopEvent = stopEvent
    for (const name of ['contenteditable', 'role', 'aria-label', 'aria-multiline']) {
      const previous = host.getAttribute(name)
      this.cleanup(() => reportAttribute(host, name, previous))
    }
  }

  rename(name?: string): void {
    reportAttribute(this.#host, 'aria-label', name ?? this.#label)
  }

  apply(readOnly: boolean, name?: string): void {
    this.#host.setAttribute('contenteditable', readOnly ? 'false' : 'true')
    this.#host.setAttribute('role', readOnly ? 'article' : 'textbox')
    reportAttribute(this.#host, 'aria-multiline', readOnly ? null : 'true')
    this.rename(name)
  }

  ignores = (event: Event): boolean => {
    const target = event.target as Node | null
    const element = target?.nodeType === 1 ? target as Element : target?.parentElement
    // 宿主先接管的事件和嵌入控件的原生编辑由它们自己处理。
    if (event.defaultPrevented || element?.closest('[data-drawma-embed], [data-drawma-task]')) return true
    if (!this.#paused()) return this.#stopEvent?.(event) ?? false
    if (writingEvents.has(event.type)) event.preventDefault()
    return true
  }

  cleanup = (callback: () => void): void => { this.#cleanup.push(callback) }

  listen = (target: EventTarget, event: string, listener: EventListener): void => {
    target.addEventListener(event, listener)
    this.cleanup(() => target.removeEventListener(event, listener))
  }

  connect({ selections, input, keyboard, clipboard, drag, table }: HostEvents): void {
    const host = this.#host
    const root = host.getRootNode()
    this.listen(host.ownerDocument, 'selectionchange', selections.read)
    if (root !== host.ownerDocument) this.listen(root, 'selectionchange', selections.read)
    this.listen(host, 'beforeinput', input.beforeInput as EventListener)
    this.listen(host, 'input', input.input as EventListener)
    this.listen(host, 'compositionstart', input.compositionStart as EventListener)
    this.listen(host, 'compositionupdate', input.compositionUpdate as EventListener)
    this.listen(host, 'compositionend', input.compositionEnd as EventListener)
    bindClipboardEvents(host, clipboard, this.listen)
    this.listen(host, 'dragstart', drag.start as EventListener)
    this.listen(host, 'dragover', drag.over as EventListener)
    this.listen(host, 'drop', drag.drop as EventListener)
    this.listen(host, 'dragend', drag.end)
    this.listen(host, 'keydown', keyboard.keyDown as EventListener)
    this.listen(host, 'keyup', clipboard.clearPlainPaste)
    this.listen(host, 'blur', keyboard.reset)
    this.listen(host, 'pointerdown', keyboard.reset)
    this.listen(host, 'pointerdown', () => table.showLine(undefined))
    this.listen(host, 'pointerdown', table.startResize as EventListener)
    this.cleanup(() => table.cancelResize())
  }

  dispose(fail: (error: unknown) => void): void {
    for (const cleanup of this.#cleanup.splice(0).reverse()) {
      try { cleanup() }
      catch (error) { fail(error) }
    }
  }
}
