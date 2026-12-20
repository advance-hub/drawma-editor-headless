import type { CommitObserver, DocumentReader } from '../core/index.ts'
import type { BlockProjection, BlockView } from './block-projection.ts'
import type { DomRanges } from './dom-ranges.ts'
import { CommitProjection } from './commit-projection.ts'
import type { CompositionController } from './composition-controller.ts'
import type { EditController } from './edit-controller.ts'
import type { FormatController } from './format-controller.ts'
import type { HostBindings } from './host-bindings.ts'
import type { LayoutIndex } from './layout-index.ts'
import type { nativeEditing } from './native-editing.ts'
import type { BrowserRuntimeDynamicOptions, RuntimeConfiguration } from './runtime-configuration.ts'
import type { SearchController } from './search-controller.ts'
import type { SelectionBridge } from './selection-bridge.ts'
import type { SelectionController } from './selection-controller.ts'
import type { TableController } from './table-controller.ts'
import type { TextProjection } from './text-projection.ts'
import type { ViewportController } from './viewport-controller.ts'

interface LifecyclePorts {
  readonly config: RuntimeConfiguration
  readonly bindings: HostBindings
  readonly blocks: BlockProjection
  readonly viewport: ViewportController<BlockView>
  readonly projection: TextProjection
  readonly composition: CompositionController
  readonly bridge: SelectionBridge
  readonly selections: SelectionController
  readonly native: ReturnType<typeof nativeEditing>
  readonly table: TableController
  readonly edits: Pick<EditController, 'local' | 'endTyping'>
  readonly formatting: Pick<FormatController, 'refreshScope' | 'clearTyping'>
  readonly search: Pick<SearchController, 'invalidate'>
  readonly ranges: Pick<DomRanges, 'onMapping'>
  invalidateInlineEdits(): void
}

/** 一个实例独占一次宿主挂载。所有控制器就绪后才监听提交，失败和正常退出共用释放顺序。 */
export class RuntimeLifecycle {
  readonly commits: CommitProjection
  readonly #ports: LifecyclePorts
  #disposed = false

  constructor(layout: LayoutIndex, ports: LifecyclePorts) {
    this.#ports = ports
    const { config, blocks, viewport, projection, composition, bridge, selections, native, table, edits, formatting } = ports
    this.commits = new CommitProjection(config.reader, layout, {
      blocks, viewport, text: projection, composition, bridge, selections, drag: native.drag,
      options: config.current, fail: config.fail, diagnose: config.diagnose,
      resetInput: () => {
        table.showLine(undefined)
        table.cancelResize()
        native.input.clearNativeTarget()
        edits.endTyping()
        formatting.clearTyping()
      },
      applyHostOptions: () => this.#applyHostOptions(),
      refreshScope: () => formatting.refreshScope(),
      nativeTarget: () => native.input.nativeTarget,
      confirming: () => native.input.confirming,
    })
  }

  get disposed(): boolean { return this.#disposed }

  mount(source: Pick<DocumentReader, 'subscribe'>): void {
    const { bindings, projection, native, selections, table } = this.#ports
    try {
      this.#applyHostOptions()
      this.commits.initialize()
      projection.connect()
      bindings.cleanup(source.subscribe(this.#onCommit))
      bindings.connect({ ...native, selections, table })
    } catch (error) {
      this.dispose()
      throw error
    }
  }

  readonly #onCommit: CommitObserver = (commit, writes) => {
    // 宿主的退订可能失败，迟到的通知不能再次接管已归还的 DOM。
    if (this.#disposed) return
    const { table, ranges, search, edits } = this.#ports
    table.showLine(undefined)
    ranges.onMapping?.(commit.mapping)
    search.invalidate()
    table.cancelResize()
    this.commits.apply(commit, writes, edits.local)
  }

  #applyHostOptions(): void {
    if (this.#disposed) return
    const { config, blocks, bindings } = this.#ports
    const { accessibleName, readOnly: configured } = config.current()
    const readOnly = configured || this.commits.paused
    const restore = config.current().nodeViews && this.#ports.bridge.hasNativeSelection()
    blocks.setReadOnly(readOnly)
    bindings.apply(!!readOnly, accessibleName)
    if (restore && !this.commits.paused) this.#ports.selections.restore()
  }

  updateOptions(options: BrowserRuntimeDynamicOptions): void {
    if (this.#disposed) return
    const { config, bindings, table, formatting, edits, native, selections, viewport } = this.#ports
    const change = config.update(options)
    if (change === 'read-only') {
      this.#ports.invalidateInlineEdits()
      table.cancelResize()
      this.#cancelComposition('read-only')
      if (this.#disposed) return
      formatting.clearTyping()
      edits.endTyping()
      native.input.clearNativeTarget(true)
      selections.restore()
      viewport.schedule()
    }
    if (change === 'read-only' || change === 'writable') this.#applyHostOptions()
    else if (change === 'rename') bindings.rename(options.accessibleName)
  }

  #cancelComposition(reason: 'read-only' | 'runtime-disposed'): boolean {
    const slot = this.#ports.composition.cancel(reason)
    // 交出草稿的同步回调可能已销毁本实例。空文档的候选槽就是宿主本身。
    if (!slot || this.#disposed) return false
    this.commits.restoreSlot(slot)
    return true
  }

  preserveComposition(): void {
    if (this.#disposed) return
    try {
      if (this.#cancelComposition('runtime-disposed')) this.#ports.selections.restore()
    } catch (error) { this.#ports.config.fail(error) }
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    const { search, composition, viewport, projection, bindings, config, blocks, native, selections } = this.#ports
    search.invalidate()
    composition.cancel('runtime-disposed')
    viewport.dispose()
    projection.dispose()
    bindings.dispose(config.fail)
    blocks.clear()
    native.input.clearNativeTarget()
    selections.dispose()
    native.drag.clear()
    blocks.host.replaceChildren()
  }
}
