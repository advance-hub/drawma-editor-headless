import { assertArray, assertKey, assertObject, equalJson } from './json.ts'
import { emptyTextSlots, type Overlay } from './overlay.ts'
import { OrderedSequence, type SequenceLocation } from './order.ts'
import { textMoveDestinationOffset, type MapStep } from './position.ts'
import { invariantReadsChangedAttrs, type BlockInvariant, type SchemaRegistry } from './schema.ts'
import { checkLength, freezeRecord, indexTree, readTexts, snapshotTexts, type DocumentLimits } from './snapshot.ts'
import { type MarkPool, type TextBuffer } from './text.ts'
import { DocumentError, type AttrPatch, type BlockRecord, type JsonValue, type Operation, type Point, type RestorableBlock, type RichTextSlice } from './types.ts'

/** 宿主可通过类型扩展声明额外来源。运行时仍须由对应引擎实例处理。 */
export interface HostCommitOrigins {}
export type CommitOrigin = 'local' | 'remote' | 'history' | 'migration' | Extract<keyof HostCommitOrigins, string>
type Op<Kind extends Operation['kind']> = Extract<Operation, { kind: Kind }>

interface TransactionContext {
  readonly overlay: Overlay
  readonly schema: SchemaRegistry
  readonly pool: MarkPool
  readonly rootId: string
  readonly limits: DocumentLimits
  readonly origin: CommitOrigin
  readonly captureInverse: boolean
  readonly shouldRetire?: (id: string) => boolean
}

function slotInput(input: Op<'block.insert'>['initialText']): Readonly<Record<string, RichTextSlice>> {
  if (input === undefined) return {}
  return Array.isArray(input) ? { body: input } : input as Readonly<Record<string, RichTextSlice>>
}

// 逆操作随后统一复制和冻结。常见的单正文槽无需先构造一次快照字典。
const noRestoreText = Object.freeze({})
function restoreTexts(slots: ReadonlyMap<string, TextBuffer> | undefined): RestorableBlock['texts'] {
  if (!slots?.size) return noRestoreText
  const body = slots.size === 1 && slots.get('body')
  if (body) return body.length ? { body: body.toRuns() } : noRestoreText
  return snapshotTexts(slots)
}

export class Transaction {
  readonly steps: MapStep[] = []
  readonly #context: TransactionContext
  readonly #parentsToValidate = new Set<string>()
  readonly #invariantsToValidate = new Map<string, Set<BlockInvariant>>()
  readonly #locate = (id: string, location: SequenceLocation | undefined) => this.#overlay.locations.set(id, location)

  constructor(context: TransactionContext) {
    this.#context = context
  }

  get #overlay() { return this.#context.overlay }
  get #schema() { return this.#context.schema }
  get #limits() { return this.#context.limits }

  applyGroup(ops: readonly Operation[], from: number, end: number): readonly Operation[] {
    const inverse: (readonly Operation[])[] = []
    for (let index = from; index < end;) {
      const op = ops[index++]
      // 换父改型在旧、新父级下各自只有一种合法类型。只合并同一分组中紧邻的同块操作。
      if (op?.kind === 'block.retype' && index < end) {
        const move = ops[index]
        if (move?.kind === 'block.move' && move.id === op.id &&
            this.#schema.canRetypeWithParent(op.expectedType, op.type)) {
          assertObject(op, '操作')
          assertObject(move, '操作')
          const result = this.#retype(op, move)
          if (result.length) inverse.push(result)
          index++
          continue
        }
      }
      let batch: Op<'block.insert'>[] | undefined
      // 不跨越事务分组、其它操作或不同锚点，确保依赖前序插入结果的操作能读到完整顺序。
      if (op?.kind === 'block.insert') {
        while (index < end) {
          const next = ops[index]
          if (next?.kind !== 'block.insert' || next.parent !== op.parent || next.before !== op.before) break
          batch ??= [op]
          batch.push(next)
          index++
        }
      }
      const result = batch ? this.#insertMany(batch) : this.#apply(op)
      if (result.length) inverse.push(result)
    }
    return inverse.length ? inverse.reverse().flat() : []
  }

  #apply(op: Operation): readonly Operation[] {
    assertObject(op, '操作')
    switch (op.kind) {
      case 'block.insert': return this.#insert(op)
      case 'block.move': return this.#move(op)
      case 'block.delete': return this.#delete(op)
      case 'block.setAttrs': return this.#setAttrs(op)
      case 'block.retype': return this.#retype(op)
      case 'text.delta': return this.#delta(op)
      case 'text.move': return this.#moveText(op)
      case 'block.split': return this.#split(op)
      case 'block.merge': return this.#merge(op)
      case 'block.restore': return this.#restore(op)
      default: throw new DocumentError('invalid-data', '未知文档操作')
    }
  }

  validate() {
    if (this.#overlay.records.size > this.#limits.maxBlocks || this.#overlay.retired.size > this.#limits.maxRetiredIds) {
      throw new DocumentError('limit', '文档活跃块或退役块超出上限')
    }
    const get = (id: string) => this.#overlay.records.get(id)
    for (const id of this.#parentsToValidate) {
      const block = get(id)
      if (block) this.#schema.validateChildren(block, this.#children(id), get, true)
    }
    const children = (id: string) => this.#children(id)
    for (const [id, rules] of this.#invariantsToValidate) {
      const block = get(id)
      if (block) this.#schema.validateInvariants(block, children, get, rules)
    }
    this.#parentsToValidate.clear()
    this.#invariantsToValidate.clear()
  }

  #record(id: string): BlockRecord {
    assertKey(id, '块 ID')
    const record = this.#overlay.records.get(id)
    if (!record) throw new DocumentError('conflict', `块 ${id} 不存在`)
    return record
  }

  #parent(id: string): string {
    const parent = this.#overlay.parents.get(id)
    if (!parent) throw new DocumentError('schema', `根块 ${id} 不允许该操作`)
    return parent
  }

  #children(id: string): OrderedSequence {
    return this.#overlay.children.get(id) ?? OrderedSequence.empty
  }

  #rank(children: OrderedSequence, id: string): number {
    const rank = children.rank(id, this.#overlay.locations.get(id))
    if (rank === undefined) throw new DocumentError('conflict', `父级顺序中找不到块 ${id}`)
    return rank
  }

  #text(id: string, slot: string): TextBuffer {
    this.#record(id)
    assertKey(slot, '文本 slot')
    const text = this.#overlay.texts.get(id)?.get(slot)
    if (!text) throw new DocumentError('schema', `块 ${id} 不支持文本 slot ${slot}`)
    return text
  }

  #newRecord(record: BlockRecord, restore = false): BlockRecord {
    const frozen = freezeRecord(record, this.#schema)
    if (frozen.type === this.#schema.rootType) throw new DocumentError('schema', '根块类型只能作为根使用')
    if (this.#overlay.records.get(frozen.id) || (this.#overlay.retired.get(frozen.id) === true) !== restore) {
      throw new DocumentError('conflict', restore ? `块 ${frozen.id} 不可恢复` : `块 ID ${frozen.id} 已使用`)
    }
    return frozen
  }

  #allowRestore() {
    if (this.#context.origin === 'local') throw new DocumentError('schema', '恢复块必须通过历史或同步事务')
  }

  #markInvariants(id: string, changedAttrs?: readonly string[]) {
    let current: string | undefined = id
    for (let depth = 0; current !== undefined && depth <= this.#schema.maxInvariantDepth; depth++) {
      const block = this.#overlay.records.get(current)
      const invariants = block && this.#schema.require(block.type).invariants
      if (invariants) {
        let pending = this.#invariantsToValidate.get(current)
        for (const rule of invariants) {
          if (rule.descendantDepth < depth) continue
          // 子块顺序、成员或类型变动仍按深度调度全部规则，字段声明只用于属性补丁。
          if (changedAttrs && !invariantReadsChangedAttrs(this.#schema, rule, depth, changedAttrs)) continue
          if (!pending) this.#invariantsToValidate.set(current, pending = new Set())
          pending.add(rule)
        }
      }
      current = this.#overlay.parents.get(current)
    }
  }

  #setChildren(parent: string, children: OrderedSequence) {
    this.#overlay.children.set(parent, children.length ? children : undefined)
    this.#parentsToValidate.add(parent)
    this.#markInvariants(parent)
  }

  #insertChild(parent: string, id: string, before: string | null) {
    this.#schema.validateChildType(this.#record(parent), this.#record(id))
    const children = this.#children(parent)
    const index = this.#anchorIndex(children, before)
    this.#setChildren(parent, children.insert(index, id, this.#locate))
    this.#overlay.parents.set(id, parent)
  }

  #anchorIndex(children: OrderedSequence, before: string | null): number {
    if (before === null) return children.length
    assertKey(before, '顺序锚点')
    const index = children.rank(before, this.#overlay.locations.get(before))
    if (index === undefined) throw new DocumentError('conflict', `顺序锚点 ${before} 已不在目标父块内`)
    return index
  }

  #removeChild(parent: string, id: string): string | null {
    const children = this.#children(parent)
    const index = this.#rank(children, id)
    this.#setChildren(parent, children.remove(index, this.#locate))
    return children.at(index + 1) ?? null
  }

  #depth(id: string, forbidden?: string): number {
    let depth = 0
    let current: string | undefined = id
    while (current !== undefined) {
      if (current === forbidden) throw new DocumentError('schema', '不能将块移动到自身或后代中')
      if (current === this.#context.rootId) return depth
      current = this.#overlay.parents.get(current)
      depth++
    }
    throw new DocumentError('schema', '块未连接到文档根')
  }

  #checkDepth(depth: number) {
    if (depth > this.#limits.maxDepth) throw new DocumentError('limit', '文档结构超出最大深度')
  }

  #retire(id: string) {
    if (this.#context.shouldRetire?.(id) !== false) this.#overlay.retired.set(id, true)
  }

  #create(record: BlockRecord, texts: Readonly<Record<string, RichTextSlice>>) {
    this.#overlay.records.set(record.id, record)
    const slots = readTexts(record, texts, this.#schema, this.#context.pool, this.#limits)
    if (slots.size) this.#overlay.texts.set(record.id, slots)
    this.#parentsToValidate.add(record.id)
    this.#markInvariants(record.id)
  }

  #insert(op: Op<'block.insert'>): readonly Operation[] {
    this.#record(op.parent)
    this.#checkDepth(this.#depth(op.parent) + 1)
    const record = this.#newRecord(op.record)
    this.#create(record, slotInput(op.initialText))
    this.#insertChild(op.parent, record.id, op.before)
    return this.#context.captureInverse ? [{ kind: 'block.delete', id: record.id }] : []
  }

  #insertMany(ops: readonly Op<'block.insert'>[]): readonly Operation[] {
    const first = ops[0]
    const parent = this.#record(first.parent)
    this.#checkDepth(this.#depth(parent.id) + 1)
    const children = this.#children(parent.id)
    const ids: string[] = []
    let rank = 0
    for (const op of ops) {
      assertObject(op, '操作')
      const record = this.#newRecord(op.record)
      this.#create(record, slotInput(op.initialText))
      this.#schema.validateChildType(parent, record)
      // 首项仍在记录、正文和父子类型检查之后校验锚点。连续插入不会移除这个锚点。
      if (!ids.length) rank = this.#anchorIndex(children, first.before)
      this.#overlay.parents.set(record.id, parent.id)
      ids.push(record.id)
    }
    this.#setChildren(parent.id, children.insertMany(rank, ids, this.#locate))
    return this.#context.captureInverse ? ids.reverse().map(id => ({ kind: 'block.delete', id })) : []
  }

  #move(op: Op<'block.move'>): readonly Operation[] {
    this.#record(op.id)
    this.#record(op.parent)
    const source = this.#parent(op.id)
    if (op.expectedParent !== undefined && op.expectedParent !== source) {
      throw new DocumentError('conflict', `块 ${op.id} 的原父级已改变`)
    }
    if (source === op.parent) {
      const children = this.#children(source)
      const from = this.#rank(children, op.id)
      const anchor = this.#anchorIndex(children, op.before)
      const to = anchor > from ? anchor - 1 : anchor
      if (from === to) return []
      this.#setChildren(source, children.move(from, to, this.#locate))
      return this.#context.captureInverse ?
        [{ kind: 'block.move', id: op.id, parent: source, before: children.at(from + 1) ?? null, expectedParent: source }] : []
    }
    const newDepth = this.#depth(op.parent, op.id) + 1
    if (newDepth > this.#depth(op.id)) {
      const stack = [{ id: op.id, depth: newDepth }]
      while (stack.length) {
        const { id, depth } = stack.pop()!
        this.#checkDepth(depth)
        for (const child of this.#children(id)) stack.push({ id: child, depth: depth + 1 })
      }
    }
    const before = this.#removeChild(source, op.id)
    this.#insertChild(op.parent, op.id, op.before)
    return this.#context.captureInverse ?
      [{ kind: 'block.move', id: op.id, parent: source, before, expectedParent: op.parent }] : []
  }

  #nearestText(id: string, direction: -1 | 1): Point | undefined {
    const stack = [{ id, visitBody: direction > 0 }]
    while (stack.length) {
      const { id: current, visitBody } = stack.pop()!
      if (visitBody) {
        const point = this.#point(current, direction)
        if (point) return point
        if (direction < 0) continue
      }
      const children = this.#children(current)
      if (direction > 0) {
        for (let index = children.length - 1; index >= 0; index--) stack.push({ id: children.at(index)!, visitBody: true })
      } else {
        // 正文排在子块之前，倒序遍历时要先检查全部子块。
        stack.push({ id: current, visitBody: true })
        for (const child of children) stack.push({ id: child, visitBody: false })
      }
    }
  }

  #point(id: string, direction: -1 | 1): Point | undefined {
    const slot = this.#overlay.texts.get(id)?.entries().next().value
    if (slot) return { blockId: id, slot: slot[0], offset: direction > 0 ? 0 : slot[1].length, assoc: direction }
  }

  #fallback(id: string): Point | undefined {
    let current = id
    let parent = this.#overlay.parents.get(current)
    while (parent !== undefined) {
      const siblings = this.#children(parent)
      const index = this.#rank(siblings, current)
      for (const sibling of siblings.iterate(index + 1)) {
        const point = this.#nearestText(sibling, 1)
        if (point) return point
      }
      for (let previous = index - 1; previous >= 0; previous--) {
        const point = this.#nearestText(siblings.at(previous)!, -1)
        if (point) return point
      }
      const parentPoint = this.#point(parent, -1)
      if (parentPoint) return parentPoint
      current = parent
      parent = this.#overlay.parents.get(current)
    }
  }

  #removeRecord(id: string, restore?: RestorableBlock[]) {
    const record = this.#overlay.records.set(id, undefined)
    if (!record) throw new DocumentError('conflict', `块 ${id} 不存在`)
    const children = this.#overlay.children.set(id, undefined) ?? OrderedSequence.empty
    this.#overlay.parents.set(id, undefined)
    this.#overlay.locations.set(id, undefined)
    const slots = this.#overlay.texts.set(id, undefined)
    if (restore) restore.push({ record, children: children.toArray(), texts: restoreTexts(slots) })
    this.#retire(id)
    return children
  }

  #delete(op: Op<'block.delete'>): readonly Operation[] {
    this.#record(op.id)
    const parent = this.#parent(op.id)
    const fallback = this.#fallback(op.id)
    const before = this.#removeChild(parent, op.id)
    const stack = [op.id]
    const blocks: RestorableBlock[] | undefined = this.#context.captureInverse ? [] : undefined
    while (stack.length) {
      const id = stack.pop()!
      const children = this.#removeRecord(id, blocks)
      for (let index = children.length - 1; index >= 0; index--) stack.push(children.at(index)!)
      this.steps.push(fallback ? { kind: 'delete', id, fallback } : { kind: 'delete', id })
    }
    return blocks ? [{ kind: 'block.restore', rootId: op.id, parent, before, blocks }] : []
  }

  #setAttrs({ id, patch }: Op<'block.setAttrs'>): readonly Operation[] {
    const record = this.#record(id)
    if (this.#schema.require(record.type).readonlyAttrs) throw new DocumentError('schema', `块 ${id} 的属性只读`)
    assertObject(patch, '属性补丁')
    const set = patch.set === undefined ? {} : patch.set
    const unset = patch.unset === undefined ? [] : patch.unset
    assertObject(set, '设置属性')
    assertArray(unset, '清除属性')
    const entries = new Map(Object.entries(record.attrs))
    const restore: [string, JsonValue][] = []
    const clear: string[] = []
    const seen = new Set<string>()
    const changedAttrs: string[] = []
    const revise = (key: string, value: JsonValue | undefined) => {
      assertKey(key, '属性键')
      if (seen.has(key)) throw new DocumentError('invalid-data', `同一补丁为属性 ${key} 指定了多个操作`)
      seen.add(key)
      const current = entries.get(key)
      if (equalJson(value, current)) return
      changedAttrs.push(key)
      if (this.#context.captureInverse) {
        if (current === undefined) clear.push(key)
        else restore.push([key, current])
      }
      if (value === undefined) entries.delete(key)
      else entries.set(key, value)
    }
    for (const [key, value] of Object.entries(set)) revise(key, value)
    for (const key of unset) revise(key, undefined)
    if (!changedAttrs.length) return []
    const attrs = Object.freeze(Object.fromEntries(entries))
    const next = freezeRecord({ id, type: record.type, attrs }, this.#schema)
    this.#overlay.records.set(id, next)
    const parent = this.#overlay.parents.get(id)
    if (parent && this.#schema.require(this.#record(parent).type).children?.validate) this.#parentsToValidate.add(parent)
    if (this.#schema.require(record.type).children?.validate) this.#parentsToValidate.add(id)
    this.#markInvariants(id, changedAttrs)
    for (const [slot, text] of this.#overlay.texts.get(id) ?? emptyTextSlots) {
      if (this.#schema.slot(record.type, slot)?.validate) this.#schema.validateText(next, slot, text)
    }
    if (!this.#context.captureInverse) return []
    const inverse: AttrPatch = { set: Object.fromEntries(restore), unset: clear }
    return [{ kind: 'block.setAttrs', id, patch: inverse }]
  }

  #delta(op: Op<'text.delta'>): readonly Operation[] {
    const before = this.#text(op.id, op.slot)
    // 同一事务可能反复修改该槽，最终写入在 Overlay 中统一与基线比较。
    const result = before.applyDelta(op.delta, this.#context.pool, this.#context.captureInverse, false, true)
    checkLength(result.text, this.#limits)
    this.#schema.validateTextDelta(this.#record(op.id), op.slot, before, result)
    this.#overlay.setText(op.id, op.slot, result.text)
    if (result.edits.length) this.steps.push({ kind: 'text', id: op.id, slot: op.slot, edits: result.edits })
    return result.inverse?.length ? [{ kind: 'text.delta', id: op.id, slot: op.slot, delta: result.inverse }] : []
  }

  #moveText({ source, destination }: Op<'text.move'>): readonly Operation[] {
    assertObject(source, '移动源范围')
    assertObject(destination, '移动目标位置')
    const before = this.#text(source.blockId, source.slot)
    const target = this.#text(destination.blockId, destination.slot)
    before.assertBoundary(source.from)
    before.assertBoundary(source.to)
    target.assertBoundary(destination.offset)
    const width = source.to - source.from
    if (width <= 0) throw new DocumentError('invalid-data', '移动源范围不能为空或倒序')

    const same = source.blockId === destination.blockId && source.slot === destination.slot
    if (same && destination.offset >= source.from && destination.offset <= source.to) return []
    const [left, tail] = before.split(source.from)
    const [moved, right] = tail.split(width)
    const remaining = left.concat(right)
    const at = textMoveDestinationOffset(source, destination)
    const [prefix, suffix] = (same ? remaining : target).split(at)
    const after = prefix.concat(moved).concat(suffix)
    checkLength(after, this.#limits)
    this.#schema.validateText(this.#record(destination.blockId), destination.slot, after)
    if (!same) {
      this.#schema.validateText(this.#record(source.blockId), source.slot, remaining)
      this.#overlay.setText(source.blockId, source.slot, remaining)
    }
    this.#overlay.setText(destination.blockId, destination.slot, after)
    this.steps.push({ kind: 'moveText', source, destination })

    if (!this.#context.captureInverse) return []
    return [{ kind: 'text.move', source: { blockId: destination.blockId, slot: destination.slot, from: at, to: at + width },
      destination: { blockId: source.blockId, slot: source.slot, offset: same && at < source.from ? source.from + width : source.from } }]
  }

  #retype({ id, expectedType, type, attrs, emptyBody }: Op<'block.retype'>, move?: Op<'block.move'>): readonly Operation[] {
    const record = this.#record(id)
    assertKey(expectedType, '原块类型')
    assertKey(type, '目标块类型')
    if (record.type !== expectedType) throw new DocumentError('conflict', `块 ${id} 的原类型已改变`)
    if (move ? (emptyBody !== undefined || move.expectedParent === undefined || move.parent === move.expectedParent)
      : (emptyBody !== undefined && emptyBody !== true) || !this.#schema.canRetype(expectedType, type, emptyBody)) {
      throw new DocumentError('schema', `不支持将块 ${id} 由 ${expectedType} 转为 ${type}`)
    }
    const parent = this.#record(this.#parent(id))
    const next = freezeRecord({ id, type, attrs }, this.#schema)
    // 换父时由 #move 检查原父级，并按改型后的记录执行目标父级、层级和循环检查。
    if (!move) this.#schema.validateChildType(parent, next)
    for (const child of this.#children(id)) this.#schema.validateChildType(next, this.#record(child))
    if (emptyBody) {
      if (this.#schema.slot(expectedType, 'body')) {
        if (this.#text(id, 'body').length) throw new DocumentError('schema', '转换前必须先移出正文')
        // 只有旧文本位置消失，块编号及父子顺序仍然有效。
        const fallback = this.#fallback(id)
        this.steps.push(fallback ? { kind: 'delete', id, fallback } : { kind: 'delete', id })
        this.#overlay.texts.set(id, undefined)
      } else {
        const slots = readTexts(next, {}, this.#schema, this.#context.pool, this.#limits)
        this.#overlay.texts.set(id, slots)
      }
    } else {
      for (const [slot, text] of this.#overlay.texts.get(id) ?? emptyTextSlots) {
        this.#schema.validateRetypedText(record, next, slot, text)
      }
    }
    this.#overlay.records.set(id, next)
    const restoreParent = move ? this.#move(move) : []
    this.#parentsToValidate.add(id)
    if (this.#schema.require(parent.type).children?.validate) this.#parentsToValidate.add(parent.id)
    this.#markInvariants(id)
    return this.#context.captureInverse ? [{ kind: 'block.retype', id, expectedType: type, type: record.type,
      attrs: record.attrs, ...(emptyBody && { emptyBody }) }, ...restoreParent] : []
  }

  #split(op: Op<'block.split'>): readonly Operation[] {
    const left = this.#record(op.id)
    const parent = this.#parent(op.id)
    const text = this.#text(op.id, op.slot)
    const restoring = op.restoreRecord !== undefined
    const leftDefinition = this.#schema.require(left.type)
    if (restoring) this.#allowRestore()
    if (restoring ? !leftDefinition.canMerge : !leftDefinition.canSplit) {
      throw new DocumentError('schema', `块 ${op.id} 不支持分割`)
    }
    const right = this.#newRecord(op.restoreRecord ?? { id: op.newId, type: left.type, attrs: left.attrs }, restoring)
    if (right.id !== op.newId) throw new DocumentError('invalid-data', '恢复块 ID 与分割新 ID 不一致')
    this.#checkDepth(this.#depth(parent) + 1)
    const [prefix, suffix] = text.split(op.offset)
    this.#schema.validateText(left, op.slot, prefix)
    this.#schema.validateText(right, op.slot, suffix)
    this.#overlay.records.set(right.id, right)
    this.#overlay.setText(right.id, op.slot, suffix)
    this.#overlay.setText(left.id, op.slot, prefix)
    this.#parentsToValidate.add(right.id)
    this.#markInvariants(right.id)
    const siblings = this.#children(parent)
    this.#insertChild(parent, right.id, siblings.at(this.#rank(siblings, left.id) + 1) ?? null)
    if (restoring) this.#overlay.retired.set(right.id, undefined)
    this.steps.push({ kind: 'split', from: left.id, to: right.id, slot: op.slot, at: op.offset })
    return this.#context.captureInverse ? [{ kind: 'block.merge', leftId: left.id, rightId: right.id, slot: op.slot, prefixLength: op.offset }] : []
  }

  #merge(op: Op<'block.merge'>): readonly Operation[] {
    const left = this.#record(op.leftId)
    const right = this.#record(op.rightId)
    const parent = this.#parent(left.id)
    const siblings = this.#children(parent)
    if (!this.#schema.require(left.type).canMerge || !this.#schema.require(right.type).canMerge ||
      siblings.at(this.#rank(siblings, left.id) + 1) !== right.id || this.#children(right.id).length > 0) {
      throw new DocumentError('schema', '合并需要相邻且兼容的文本块，右块不能包含子块')
    }
    const prefix = this.#text(left.id, op.slot)
    const text = prefix.concat(this.#text(right.id, op.slot))
    checkLength(text, this.#limits)
    this.#schema.validateText(left, op.slot, text)
    this.#overlay.setText(left.id, op.slot, text)
    this.#removeChild(parent, right.id)
    this.#removeRecord(right.id)
    this.steps.push({ kind: 'merge', from: right.id, into: left.id, slot: op.slot, prefixLength: prefix.length })
    return this.#context.captureInverse ?
      [{ kind: 'block.split', id: left.id, slot: op.slot, offset: prefix.length, newId: right.id, restoreRecord: right }] : []
  }

  #restore(op: Op<'block.restore'>): readonly Operation[] {
    this.#allowRestore()
    this.#record(op.parent)
    assertKey(op.rootId, '恢复根 ID')
    assertArray(op.blocks, '恢复块')
    const records = new Map<string, BlockRecord>()
    const children = new Map<string, readonly string[]>()
    for (const block of op.blocks) {
      assertObject(block, '恢复块')
      const record = this.#newRecord(block.record, true)
      if (records.has(record.id)) throw new DocumentError('schema', `重复恢复块 ID ${record.id}`)
      records.set(record.id, record)
      children.set(record.id, block.children)
    }
    const parents = indexTree(records, children, op.rootId, this.#limits.maxDepth - this.#depth(op.parent) - 1)
    for (const block of op.blocks) {
      const id = block.record.id
      this.#create(records.get(id)!, block.texts)
      this.#overlay.retired.set(id, undefined)
      const parent = parents.get(id)
      if (parent) this.#overlay.parents.set(id, parent)
    }
    for (const [id, list] of children) {
      const parent = records.get(id)!
      for (const child of list) this.#schema.validateChildType(parent, records.get(child)!)
      this.#setChildren(id, OrderedSequence.from(list, this.#locate))
    }
    this.#insertChild(op.parent, op.rootId, op.before)
    return this.#context.captureInverse ? [{ kind: 'block.delete', id: op.rootId }] : []
  }
}
