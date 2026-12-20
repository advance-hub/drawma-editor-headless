import { isDirectCommit } from '../core/engine.ts'
import type { Commit, TextBuffer } from '../core/index.ts'
import { adoptComposedText, patchSlot, type TextUpdates, updateFontScope, type SlotView } from './dom-text.ts'
import { readNativeCharacterEdit } from './native-edit.ts'
import type { ProjectionStyles } from './runtime-configuration.ts'

export interface TextProjectionDiagnostic {
  readonly type: 'text-projection'
  readonly path: 'single-part' | 'part-window' | 'slot-reconcile' | 'slot-rebuild'
  readonly origin?: Commit['origin']
  readonly beforeParts: number
  readonly afterParts: number
  readonly durationMs: number
}

interface SlotMutation {
  readonly text: Set<Text>
  structural: boolean
}

interface ProjectionDiagnostics {
  enabled(): boolean
  emit(event: TextProjectionDiagnostic): void
}

/** 跟踪不受运行时拥有的 DOM 变化，选择可安全使用的文本投影路径。 */
export class TextProjection {
  readonly #host: HTMLElement
  readonly #findSlot: (node: Node) => SlotView | undefined
  readonly #diagnostics: ProjectionDiagnostics
  readonly #updates?: TextUpdates
  readonly #styles?: ProjectionStyles
  readonly #decoration?: (mutation: MutationRecord) => void
  readonly #dirtySlots = new WeakMap<SlotView, SlotMutation>()
  #observer?: MutationObserver

  constructor(host: HTMLElement, findSlot: (node: Node) => SlotView | undefined, diagnostics: ProjectionDiagnostics,
    styles?: ProjectionStyles, updates?: TextUpdates, decoration?: (mutation: MutationRecord) => void) {
    this.#host = host
    this.#findSlot = findSlot
    this.#diagnostics = diagnostics
    this.#styles = styles
    this.#updates = updates
    this.#decoration = decoration
  }

  connect(): void {
    const Observer = this.#host.ownerDocument.defaultView?.MutationObserver
    if (!Observer) return
    this.#observer = new Observer(records => this.#record(records))
    this.#observer.observe(this.#host, { attributes: true, characterData: true, childList: true, subtree: true })
  }

  dispose(): void {
    this.#observer?.disconnect()
    this.#observer = undefined
  }

  canReadOffsets = (view: SlotView): boolean => {
    this.#record()
    return this.#observer !== undefined && !this.#dirtySlots.has(view)
  }

  /** 先记录外部改写，再排除本次样式写入，避免下次键入误判整个槽被改写。 */
  updateFont(view: SlotView, family?: string, scope?: string): void {
    this.#record()
    view.element.style.fontFamily = family ?? ''
    updateFontScope(view, scope)
    this.#record(undefined, view)
  }

  #record(records = this.#observer?.takeRecords() ?? [], owned?: SlotView): void {
    for (const mutation of records) {
      const slot = this.#findSlot(mutation.target)
      if (!slot) {
        this.#decoration?.(mutation)
        continue
      }
      if (slot === owned) continue
      let dirty = this.#dirtySlots.get(slot)
      if (!dirty) this.#dirtySlots.set(slot, dirty = { text: new Set(), structural: false })
      if (mutation.type === 'characterData' && !dirty.structural && dirty.text.size < 64) {
        dirty.text.add(mutation.target as Text)
      } else {
        dirty.structural = true
        dirty.text.clear()
      }
    }
  }

  #report(path: TextProjectionDiagnostic['path'], start: number | undefined, beforeParts: number, view: SlotView, origin?: Commit['origin']): void {
    if (start !== undefined) this.#diagnostics.emit({ type: 'text-projection', path, origin, beforeParts,
      afterParts: view.parts.length, durationMs: performance.now() - start })
  }

  patch(view: SlotView, buffer: TextBuffer | undefined, rebuild = false, origin?: Commit['origin'], before?: TextBuffer): void {
    const started = this.#diagnostics.enabled() ? performance.now() : undefined
    const beforeParts = view.parts.length
    this.#record()
    const needsRebuild = rebuild || this.#dirtySlots.has(view)
    if (!needsRebuild && view.projected === buffer && view.element.firstChild) return
    patchSlot(view, buffer?.toRuns() ?? [], needsRebuild, this.#observer ? before : undefined, this.#styles, this.#updates)
    view.projected = buffer
    this.#dirtySlots.delete(view)
    this.#record(undefined, view)
    this.#report(needsRebuild ? 'slot-rebuild' : 'slot-reconcile', started, beforeParts, view, origin)
  }

  repairAfterComposition(view: SlotView, buffer: TextBuffer | undefined): void {
    const exact = buffer && this.readNativeEdit(view, buffer)
    if (exact) this.restoreNativeEdit(view, exact.original)
    this.patch(view, buffer, !this.#observer)
  }

  canKeepComposition(view: SlotView, buffer: TextBuffer | undefined): boolean {
    if (!this.#observer || view.parts.length !== 1 || !buffer || buffer !== view.projected) return false
    this.#record()
    const node = view.parts[0].textNode
    const dirty = this.#dirtySlots.get(view)
    return !!node && !!dirty && !dirty.structural && dirty.text.size === 1 && dirty.text.has(node)
  }

  sync(view: SlotView, before: TextBuffer | undefined, after: TextBuffer | undefined, commit: Commit, allowLocal: boolean,
    confirming = false): void {
    this.#record()
    const op = commit.ops[0]
    if (confirming && allowLocal && after && this.canKeepComposition(view, before) && adoptComposedText(view, after)) {
      this.#dirtySlots.delete(view)
      this.#record(undefined, view)
      return
    }
    if (this.#updates && this.#observer && allowLocal && !this.#dirtySlots.has(view) &&
        isDirectCommit(commit) && commit.ops.length === 1 && op.kind === 'text.delta' &&
        op.id === view.blockId && op.slot === view.name) {
      const started = this.#diagnostics.enabled() ? performance.now() : undefined
      const beforeParts = view.parts.length
      const path = this.#updates.patchDelta(view, before, after, op.delta, this.#styles)
      if (path) {
        this.#record(undefined, view)
        this.#report(path, started, beforeParts, view, commit.origin)
        return
      }
    }
    this.patch(view, after, false, commit.origin, allowLocal ? before : undefined)
  }

  readNativeEdit(view: SlotView, buffer: TextBuffer) {
    this.#record()
    const dirty = this.#dirtySlots.get(view)
    if (dirty && !dirty.structural) return readNativeCharacterEdit(view, buffer, dirty.text)
  }

  restoreNativeEdit(view: SlotView, original: ReadonlyMap<Text, string>): void {
    for (const [node, text] of original) if (node.data !== text) node.data = text
    this.#record(undefined, view)
    this.#dirtySlots.delete(view)
  }
}
