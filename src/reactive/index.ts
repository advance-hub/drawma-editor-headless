import { batch, computed, signal, type ReadonlySignal, type Signal } from '@preact/signals-core'
import { DocumentEngine, readDocument, type BlockRecord, type DocumentReader as CoreReader, type JsonValue, type TextBuffer, type WriteView } from '../core/index.ts'
import { equalJson } from '../core/json.ts'

export interface DocumentReader {
  getBlock(id: string): BlockRecord | undefined
  getAttr(id: string, field: string): JsonValue | undefined
  getChildren(id: string): readonly string[]
  getParent(id: string): string | undefined
  getText(id: string, slot: string): TextBuffer | undefined
  idsByType(type: string): readonly string[]
}

export interface Computed<T> {
  get(): T
  subscribe(listener: () => void): () => void
  dispose(): void
}

type Domain = 'record' | 'attr' | 'children' | 'parent' | 'text' | 'type'
type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }
type TypeMembers = { readonly ids: Set<string>; value?: readonly string[] }
const noIds: readonly string[] = Object.freeze([])

function unwrap<T>(result: Result<T>): T {
  if (result.ok) return result.value
  throw result.error
}

const bindingsByEngine = new WeakMap<CoreReader, DocumentSignals>()

function readerFor(document: CoreReader): CoreReader {
  return document instanceof DocumentEngine ? readDocument(document) : document
}

/** 在投影阶段标记变化，与本次提交的正文读键一同刷新。 */
export function createProjectionDependency(document: CoreReader): {
  read(): void
  invalidate(): void
} {
  const reader = readerFor(document)
  let source: Signal<number> | undefined
  return Object.freeze({
    read() {
      if (!bindingsByEngine.get(reader)?.evaluating) return
      source ??= signal(reader.revision, { unwatched: () => { source = undefined } })
      void source.value
    },
    invalidate() {
      if (source) bindingsByEngine.get(reader)?.projectionKeys.add(source)
    },
  })
}

// 每个引擎只绑定一批读键。多个视图观察同一原子提交。
class DocumentSignals {
  readonly #keys = new Map<Domain, Map<string, Map<string, Signal<number>>>>()
  readonly #types = new Map<string, TypeMembers>()
  readonly #engine: CoreReader
  readonly #unbind: () => void
  readonly #unwatch: () => void
  readonly pending = new Set<() => void>()
  readonly projectionKeys = new Set<Signal<number>>()
  owners = 0
  evaluating = 0

  constructor(engine: CoreReader) {
    this.#engine = engine
    this.#unbind = engine.subscribe((_commit, writes) => batch(() => this.#invalidate(writes)), { phase: 'invalidate' })
    this.#unwatch = engine.subscribe(() => {
      const current = [...this.pending]
      this.pending.clear()
      const errors: unknown[] = []
      for (const notify of current) {
        try {
          notify()
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Computed observer failed')
    })
  }

  get size(): number {
    let count = 0
    for (const ids of this.#keys.values()) for (const fields of ids.values()) count += fields.size
    return count
  }

  track(domain: Domain, id: string, field = ''): void {
    if (!this.evaluating) return
    let ids = this.#keys.get(domain)
    if (!ids) this.#keys.set(domain, ids = new Map())
    let fields = ids.get(id)
    if (!fields) ids.set(id, fields = new Map())
    let source = fields.get(field)
    if (!source) {
      const fieldMap = fields
      const idMap = ids
      source = signal(this.#engine.revision, { unwatched: () => {
        fieldMap.delete(field)
        if (!fieldMap.size) idMap.delete(id)
        if (!idMap.size) this.#keys.delete(domain)
        if (domain === 'type') this.#types.delete(id)
      } })
      fields.set(field, source)
    }
    // 读取的是库的版本 Signal，文档状态仍由 Core 提供。
    void source.value
  }

  idsByType(type: string): readonly string[] {
    this.track('type', type)
    let members = this.#types.get(type)
    if (!members) {
      members = { ids: new Set() }
      const queue = [this.#engine.rootId]
      while (queue.length) {
        const id = queue.pop()!
        if (this.#engine.getBlock(id)?.type === type) members.ids.add(id)
        for (const child of this.#engine.iterateChildren(id)) queue.push(child)
      }
      if (this.evaluating) this.#types.set(type, members)
    }
    return members.value ??= members.ids.size ? Object.freeze([...members.ids].sort()) : noIds
  }

  release(): void {
    if (--this.owners > 0) return
    this.#unbind()
    this.#unwatch()
    this.#keys.clear()
    this.#types.clear()
    this.pending.clear()
    this.projectionKeys.clear()
    bindingsByEngine.delete(this.#engine)
  }

  #change(domain: Domain, id: string, field = ''): void {
    const source = this.#keys.get(domain)?.get(id)?.get(field)
    if (source) source.value = this.#engine.revision
  }

  #changeType(type: string, id: string, add: boolean): void {
    const members = this.#types.get(type)
    if (members) {
      if (add) members.ids.add(id)
      else members.ids.delete(id)
      members.value = undefined
    }
    this.#change('type', type)
  }

  #invalidate(writes: WriteView): void {
    writes.forEachRecord(null, (id, before, after) => {
      this.#change('record', id)
      for (const field of this.#keys.get('attr')?.get(id)?.keys() ?? []) {
        const previous = before && Object.hasOwn(before.attrs, field) ? before.attrs[field] : undefined
        const next = after && Object.hasOwn(after.attrs, field) ? after.attrs[field] : undefined
        if (!equalJson(previous, next)) this.#change('attr', id, field)
      }
      if (before?.type === after?.type) return
      if (before) this.#changeType(before.type, id, false)
      if (after) this.#changeType(after.type, id, true)
    })
    writes.forEachTextSlot((id, slot) => this.#change('text', id, slot))
    writes.forEachChangedChildren(id => this.#change('children', id))
    writes.forEachParent(id => this.#change('parent', id))
    for (const key of this.projectionKeys) key.value = this.#engine.revision
    this.projectionKeys.clear()
  }
}

export class ReactiveDocument implements DocumentReader {
  readonly #engine: CoreReader
  readonly #signals: DocumentSignals
  readonly #active = new Set<() => void>()
  #disposed = false

  constructor(document: CoreReader) {
    const engine = readerFor(document)
    this.#engine = engine
    let signals = bindingsByEngine.get(engine)
    if (!signals) {
      signals = new DocumentSignals(engine)
      bindingsByEngine.set(engine, signals)
    }
    this.#signals = signals
    signals.owners++
  }

  getBlock(id: string): BlockRecord | undefined {
    this.#track('record', id)
    return this.#engine.getBlock(id)
  }

  getAttr(id: string, field: string): JsonValue | undefined {
    this.#track('attr', id, field)
    return this.#engine.getAttr(id, field)
  }

  getChildren(id: string): readonly string[] {
    this.#track('children', id)
    return this.#engine.getChildren(id)
  }

  getParent(id: string): string | undefined {
    this.#track('parent', id)
    return this.#engine.getParent(id)
  }

  getText(id: string, slot: string): TextBuffer | undefined {
    this.#track('text', id, slot)
    return this.#engine.getText(id, slot)
  }

  idsByType(type: string): readonly string[] {
    this.#assertOpen()
    return this.#signals.idsByType(type)
  }

  computed<T>(evaluate: (reader: DocumentReader) => T, equals: (a: T, b: T) => boolean = Object.is): Computed<T> {
    this.#assertOpen()
    const signals = this.#signals
    const subscriptions = new Set<() => void>()
    let current: ReadonlySignal<Result<T>> | undefined
    let lifetime: Signal<boolean> | undefined
    let cached: Result<T> | undefined
    let checkedRevision = -1
    let running = false
    let disposed = false

    const assertReadable = () => {
      this.#assertOpen()
      if (disposed) throw new Error('Computed is disposed')
      if (running) throw new Error('Cyclic computed dependency')
    }

    const calculate = (): Result<T> => {
      try {
        assertReadable()
        running = true
        try {
          return this.#engine.readonly(() => {
            const value = evaluate(this)
            if (!cached?.ok || !equals(cached.value, value)) cached = { ok: true, value }
            return cached
          })
        } finally {
          running = false
        }
      } catch (error) {
        return cached = { ok: false, error }
      }
    }

    const libraryValue = () => {
      if (current) return current
      const live = signal(true)
      lifetime = live
      const value = computed(() => {
        if (!live.value) return { ok: false, error: new Error('Computed is disposed') } satisfies Result<T>
        signals.evaluating++
        try {
          return calculate()
        } finally {
          signals.evaluating--
        }
      }, {
        watched: () => { this.#active.add(dispose) },
        unwatched: () => {
          if (current !== value) return
          this.#active.delete(dispose)
          current = lifetime = undefined
          checkedRevision = -1
        },
      })
      return current = value
    }

    const dispose = () => {
      if (disposed) return
      disposed = true
      for (const stop of subscriptions) stop()
      if (lifetime) lifetime.value = false
      this.#active.delete(dispose)
      current = lifetime = cached = undefined
    }

    return Object.freeze({
      get: () => {
        assertReadable()
        if (current || signals.evaluating) return unwrap(libraryValue().value)
        // 无订阅读取只缓存当前 revision，离开读取后没有常驻的读键。
        if (checkedRevision !== this.#engine.revision) {
          checkedRevision = this.#engine.revision
          cached = calculate()
        }
        return unwrap(cached!)
      },
      subscribe: (listener: () => void) => {
        assertReadable()
        let initial: Result<T> | undefined
        let latest: Result<T> | undefined
        let active = true
        const notify = () => {
          if (!active || !latest) return
          unwrap(latest)
          listener()
        }
        const unwatch = libraryValue().subscribe(value => {
          if (!initial) initial = value
          else {
            latest = value
            signals.pending.add(notify)
          }
        })
        const stop = () => {
          if (!active) return
          active = false
          signals.pending.delete(notify)
          subscriptions.delete(stop)
          unwatch()
        }
        if (!initial?.ok) {
          stop()
          unwrap(initial!)
        }
        subscriptions.add(stop)
        return stop
      },
      dispose,
    })
  }

  get activeDependencyCount(): number {
    return this.#disposed ? 0 : this.#signals.size
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    batch(() => { for (const dispose of this.#active) dispose() })
    this.#signals.release()
  }

  #assertOpen(): void {
    if (this.#disposed) throw new Error('ReactiveDocument is disposed')
  }

  #track(domain: Domain, id: string, field?: string): void {
    this.#assertOpen()
    this.#signals.track(domain, id, field)
  }
}
