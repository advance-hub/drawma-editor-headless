import { assertArray, assertKey, assertObject, cloneJson, equalJson, type JsonFootprint } from './json.ts'
import {
  buildRunTree, concatRunTrees, emptyMarks, equalRunTrees, flattenRunTree, iterateRunTree, marksOf, maxChunkLength, measureRuns, measureRunTree, mergeTextRuns, runAt, runLength,
  iterateTreeBefore, sliceRunTree, withMarks, type RunMarkSummary, type RunTree,
} from './run-tree.ts'
import { DocumentError, type Atom, type DeltaAttributes, type DeltaPart, type JsonObject, type Mark, type RichTextSlice, type Run, type TextDelta } from './types.ts'

export interface TextEdit {
  readonly at: number
  readonly deleted: number
  readonly inserted: number
}

const emptyRuns: RichTextSlice = Object.freeze([])
const noEnds: readonly number[] = Object.freeze([])
const treePromotionSize = 2_048
const treeDemotionSize = treePromotionSize / 2

function sortedValue(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) return value.map(sortedValue)
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, nested]) => [key, sortedValue(nested)]))
}

export class MarkPool {
  readonly #entries = new Map<string, readonly Mark[]>()

  intern(marks: readonly Mark[] = emptyMarks): readonly Mark[] {
    assertArray(marks, '标记')
    if (marks.length === 0) return emptyMarks
    const seen = new Set<string>()
    const values = marks.map((mark) => {
      assertObject(mark, '标记')
      assertKey(mark.type, '标记类型')
      if (seen.has(mark.type)) throw new DocumentError('schema', '同一片段不能重复使用同类型标记')
      seen.add(mark.type)
      if (mark.attrs !== undefined) assertObject(mark.attrs, '标记属性')
      return Object.freeze(mark.attrs === undefined ? { type: mark.type } : { type: mark.type, attrs: mark.attrs })
    })
    values.sort((a, b) => a.type < b.type ? -1 : a.type > b.type ? 1 : 0)
    const key = JSON.stringify(sortedValue(values))
    const cached = this.#entries.get(key)
    if (cached) return cached
    const result = Object.freeze(values)
    // 活跃缓冲区直接保有标记，池仅缓存近期小集合。
    if (key.length <= 1_024) {
      if (this.#entries.size >= 2_048) this.#entries.delete(this.#entries.keys().next().value!)
      this.#entries.set(key, result)
    }
    return result
  }

  clear(): void {
    this.#entries.clear()
  }
}

function normalizeRun(run: Run, pool: MarkPool): Run {
  assertObject(run, '文本片段')
  const marks = pool.intern(run.marks)
  if ('text' in run) {
    if (typeof run.text !== 'string' || !run.text.isWellFormed() || 'atomId' in run) {
      throw new DocumentError('invalid-data', '文本片段必须包含合法 UTF-16 文本')
    }
    return withMarks({ text: run.text }, marks)
  }
  assertKey(run.atomId, '内联原子 ID')
  assertKey(run.atomType, '内联原子类型')
  assertObject(run.attrs, '内联原子属性')
  return withMarks({ atomId: run.atomId, atomType: run.atomType, attrs: run.attrs }, marks)
}

function isTrailingSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff
}

class RunBuilder {
  readonly #runs: Run[] = []
  #pending: Extract<Run, { readonly text: string }> | undefined
  #parts: string[] | undefined

  add(run: Run) {
    if ('text' in run) {
      if (run.text.length === 0) return
      if (this.#pending && equalJson(marksOf(this.#pending), marksOf(run))) {
        (this.#parts ??= [this.#pending.text]).push(run.text)
        return
      }
      this.#flush()
      this.#pending = run
      return
    }
    this.#flush()
    this.#runs.push(run)
  }

  #flush() {
    if (!this.#pending) return
    this.#runs.push(this.#parts ? withMarks({ text: this.#parts.join('') }, marksOf(this.#pending)) : this.#pending)
    this.#pending = undefined
    this.#parts = undefined
  }

  finish(): RichTextSlice {
    this.#flush()
    return this.#runs.length ? Object.freeze(this.#runs) : emptyRuns
  }
}

class ChunkBuilder {
  readonly #runs: Run[] = []

  add(run: Run) {
    if (!('text' in run)) {
      this.#runs.push(run)
      return
    }
    const { text } = run
    if (text.length === 0) return
    if (text.length <= maxChunkLength) {
      this.#addBounded(run)
      return
    }
    const marks = marksOf(run)
    const units = new Uint16Array(maxChunkLength)
    for (let start = 0; start < text.length;) {
      let end = Math.min(text.length, start + maxChunkLength)
      if (isTrailingSurrogate(text.charCodeAt(end))) end--
      const length = end - start
      // 独立拥有长输入的叶片，局部删除后小片段不会引用整个原始字符串。
      for (let index = 0; index < length; index++) units[index] = text.charCodeAt(start + index)
      const chunk = String.fromCharCode(...units.subarray(0, length))
      this.#addBounded(withMarks({ text: chunk }, marks))
      start = end
    }
  }

  #addBounded(run: Extract<Run, { readonly text: string }>) {
    const last = this.#runs[this.#runs.length - 1]
    const merged = last && mergeTextRuns(last, run)
    if (merged) {
      this.#runs[this.#runs.length - 1] = merged
    } else {
      this.#runs.push(run)
    }
  }

  finish(): RichTextSlice {
    return this.#runs.length ? Object.freeze(this.#runs) : emptyRuns
  }
}

function partLength(length: number) {
  if (!Number.isSafeInteger(length) || length <= 0) {
    throw new DocumentError('invalid-data', 'Delta 的 retain/delete 必须是正整数')
  }
  return length
}

function readAttributes(value: DeltaAttributes | undefined): DeltaAttributes {
  if (value === undefined) return {}
  assertObject(value, 'Delta 标记属性')
  for (const [key, attributes] of Object.entries(value)) {
    assertKey(key, 'Delta 标记类型')
    if (attributes !== true && attributes !== null) assertObject(attributes, '标记属性')
  }
  return value
}

function updateMarks(marks: readonly Mark[], attributes: DeltaAttributes, pool: MarkPool): readonly Mark[] {
  const entries = Object.entries(attributes)
  if (!entries.length) return marks
  const next = new Map(marks.map((mark) => [mark.type, mark]))
  for (const [type, value] of entries) {
    if (value === null) next.delete(type)
    else next.set(type, value === true ? { type } : { type, attrs: value })
  }
  return pool.intern([...next.values()])
}

function invertMarks(marks: readonly Mark[], after: readonly Mark[], patch: DeltaAttributes): DeltaAttributes | undefined {
  const entries: [string, JsonObject | true | null][] = []
  for (const type of Object.keys(patch)) {
    const beforeMark = marks.find((mark) => mark.type === type)
    const afterMark = after.find((mark) => mark.type === type)
    if (!equalJson(beforeMark, afterMark)) entries.push([type, beforeMark ? beforeMark.attrs ?? true : null])
  }
  if (entries.length) return Object.freeze(Object.fromEntries(entries))
}

export function insertRun(run: Run): DeltaPart {
  const attributes = Object.fromEntries<JsonObject | true>((run.marks ?? emptyMarks).map((mark) => [mark.type, mark.attrs ?? true]))
  const insert = 'text' in run ? run.text : { atomId: run.atomId, atomType: run.atomType, attrs: run.attrs }
  return Object.keys(attributes).length ? { insert, attributes } : { insert }
}

export interface AppliedTextDelta {
  readonly text: TextBuffer
  readonly edits: readonly TextEdit[]
  readonly inverse?: TextDelta
  readonly changes?: TextDeltaChanges
}

export interface TextDeltaChanges {
  readonly revisedRuns: readonly Run[]
  readonly insertedAtoms: readonly Atom[]
  readonly deletedAtomIds: readonly string[]
}

export class TextBuffer {
  static readonly empty = new TextBuffer(emptyRuns)
  readonly length: number
  /** 所有 Runs 均为同一标记集的纯文本时有效，含原子或混合标记时为 undefined。 */
  readonly uniformMarks: readonly Mark[] | undefined
  readonly #runs: RichTextSlice
  readonly #ends: readonly number[]
  readonly #tree: RunTree | undefined
  #canonical: RichTextSlice | undefined
  #snapshotFootprint: JsonFootprint | undefined

  private constructor(runs: RichTextSlice, tree?: RunTree) {
    this.#runs = runs
    this.#tree = tree
    if (tree) {
      this.#ends = noEnds
      this.length = tree.length
      this.uniformMarks = tree.uniformMarks
      Object.freeze(this)
      return
    }
    // 单片段的唯一终点就是总长，短段落无需单独的二分索引。
    if (runs.length === 1) {
      const run = runs[0]
      this.#ends = noEnds
      this.length = runLength(run)
      this.uniformMarks = 'text' in run ? marksOf(run) : undefined
      this.#canonical = runs
      Object.freeze(this)
      return
    }
    let length = 0
    let previous: Run | undefined
    let canonical = true
    const uniform = runs[0] ? marksOf(runs[0]) : emptyMarks
    let isUniform = true
    this.#ends = runs.map((run) => {
      const marks = marksOf(run)
      if (!('text' in run) || !equalJson(marks, uniform)) isUniform = false
      if (previous && 'text' in previous && 'text' in run && equalJson(marksOf(previous), marks)) canonical = false
      previous = run
      return length += runLength(run)
    })
    this.length = length
    this.uniformMarks = isUniform ? uniform : undefined
    if (canonical) this.#canonical = runs
    Object.freeze(this)
  }

  static fromRuns(runs: RichTextSlice): TextBuffer {
    return TextBuffer.fromValidatedRuns(cloneJson(runs), new MarkPool())
  }

  /** 引擎只传入已被冻结的 JSON，池由同一文档内的缓冲区共用。 */
  static fromValidatedRuns(runs: RichTextSlice, pool: MarkPool): TextBuffer {
    assertArray(runs, '文本片段')
    if (runs.length === 0) return TextBuffer.empty
    const first = normalizeRun(runs[0], pool)
    if (runs.length === 1 && runLength(first) <= maxChunkLength) {
      return runLength(first) ? new TextBuffer(Object.freeze([first])) : TextBuffer.empty
    }
    const builder = new ChunkBuilder()
    builder.add(first)
    for (let i = 1; i < runs.length; i++) builder.add(normalizeRun(runs[i], pool))
    return TextBuffer.fromOwnedRuns(builder.finish())
  }

  private static fromOwnedRuns(runs: RichTextSlice) {
    if (runs.length >= treePromotionSize) return new TextBuffer(emptyRuns, buildRunTree(runs))
    return runs.length ? new TextBuffer(runs) : TextBuffer.empty
  }

  private static fromRunTree(tree: RunTree | undefined): TextBuffer {
    if (!tree) return TextBuffer.empty
    if (tree.runCount >= treeDemotionSize) return new TextBuffer(emptyRuns, tree)
    const builder = new ChunkBuilder()
    for (const run of iterateRunTree(tree, 0, tree.length)) builder.add(run)
    return TextBuffer.fromOwnedRuns(builder.finish())
  }

  /** 混合格式长槽按 Delta 局部更新图元 ID。 */
  get usesRunTree(): boolean {
    return this.#tree !== undefined
  }

  readMarkSummary(): RunMarkSummary | undefined {
    if (!this.#tree) return undefined
    const { containsAtom, textMarkTypes, atomMarkTypes } = this.#tree
    return { containsAtom, textMarkTypes: textMarkTypes?.slice(), atomMarkTypes: atomMarkTypes?.slice() }
  }

  toRuns(): RichTextSlice {
    if (!this.#canonical) {
      if (this.#tree?.canonical) this.#canonical = flattenRunTree(this.#tree)
      else {
        const builder = new RunBuilder()
        for (const run of this.iterateRuns()) builder.add(run)
        this.#canonical = builder.finish()
      }
    }
    return this.#canonical
  }

  /** 使用规范快照口径计费，持久树共享的节点无需重新扫描。 */
  measureSnapshot(): JsonFootprint {
    return this.#snapshotFootprint ??= this.#tree ? measureRunTree(this.#tree) : measureRuns(this.#runs)
  }

  plainText(): string {
    if (this.#tree) {
      return Array.from(iterateRunTree(this.#tree, 0, this.length), run => 'text' in run ? run.text : '\ufffc').join('')
    }
    if (this.#runs.length === 1) {
      const run = this.#runs[0]
      return 'text' in run ? run.text : '\ufffc'
    }
    return this.#runs.map((run) => 'text' in run ? run.text : '\ufffc').join('')
  }

  equals(other: TextBuffer): boolean {
    if (this === other) return true
    if (this.length !== other.length) return false
    if (this.#tree && other.#tree) return equalRunTrees(this.#tree, other.#tree)
    if (this.#tree || other.#tree) return equalJson(this.toRuns(), other.toRuns())
    let left = 0
    let right = 0
    let leftOffset = 0
    let rightOffset = 0
    while (left < this.#runs.length) {
      const a = this.#runs[left]
      const b = other.#runs[right]
      if (a === b && leftOffset === rightOffset) {
        left++
        right++
        leftOffset = rightOffset = 0
        continue
      }
      if ('text' in a && 'text' in b) {
        if (!equalJson(marksOf(a), marksOf(b))) return false
        const consumed = Math.min(a.text.length - leftOffset, b.text.length - rightOffset)
        if (a.text.slice(leftOffset, leftOffset + consumed) !== b.text.slice(rightOffset, rightOffset + consumed)) return false
        leftOffset += consumed
        rightOffset += consumed
        if (leftOffset === a.text.length) {
          left++
          leftOffset = 0
        }
        if (rightOffset === b.text.length) {
          right++
          rightOffset = 0
        }
      } else {
        if (!equalJson(a, b)) return false
        left++
        right++
      }
    }
    return true
  }

  #runIndex(offset: number) {
    let low = 0
    let high = this.#ends.length
    while (low < high) {
      const mid = low + ((high - low) >>> 1)
      if (this.#ends[mid] <= offset) low = mid + 1
      else high = mid
    }
    return low
  }

  assertBoundary(offset: number): void {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.length) {
      throw new DocumentError('invalid-data', '文本偏移超出范围')
    }
    if (offset === this.length) return
    const location = this.#tree ? runAt(this.#tree, offset) : undefined
    const index = location ? 0 : this.#runIndex(offset)
    const run = location?.run ?? this.#runs[index]
    const runOffset = location?.offset ?? offset - (this.#ends[index - 1] ?? 0)
    if (run && 'text' in run && runOffset > 0) {
      const unit = run.text.charCodeAt(runOffset)
      if (isTrailingSurrogate(unit)) throw new DocumentError('invalid-data', '文本偏移拆开了 UTF-16 代理对')
    }
  }

  /** 遍历有界的内部片段。需要导出合并后的交换格式时读取 toRuns 或 slice。 */
  *iterateRuns(from = 0, to = this.length): IterableIterator<Run> {
    this.assertBoundary(from)
    this.assertBoundary(to)
    if (from > to) throw new DocumentError('invalid-data', '文本区间方向非法')
    if (from === to) return
    if (this.#tree) {
      yield* iterateRunTree(this.#tree, from, to)
      return
    }
    let index = this.#runIndex(from)
    let start = this.#ends[index - 1] ?? 0
    while (start < to) {
      const run = this.#runs[index]
      const end = this.#ends[index] ?? this.length
      if ('text' in run && (start < from || end > to)) {
        yield withMarks({ text: run.text.slice(Math.max(0, from - start), to - start) }, run.marks ?? emptyMarks)
      } else {
        yield run
      }
      start = end
      index++
    }
  }

  /** 从指定边界向前读取片段，片段内的字符仍按原顺序排列。 */
  *iterateRunsBefore(to: number): IterableIterator<Run> {
    this.assertBoundary(to)
    if (!to) return
    if (this.#tree) {
      yield* iterateTreeBefore(this.#tree, to)
      return
    }
    for (let i = this.#runIndex(to - 1); i >= 0; i--) {
      const run = this.#runs[i]
      yield (this.#ends[i] ?? this.length) > to && 'text' in run
        ? withMarks({ text: run.text.slice(0, to - (this.#ends[i - 1] ?? 0)) }, marksOf(run)) : run
    }
  }

  slice(from: number, to: number): RichTextSlice {
    if (from === 0 && to === this.length) return this.toRuns()
    const builder = new RunBuilder()
    for (const run of this.iterateRuns(from, to)) builder.add(run)
    return builder.finish()
  }

  split(offset: number): readonly [TextBuffer, TextBuffer] {
    this.assertBoundary(offset)
    if (offset === 0) return [TextBuffer.empty, this]
    if (offset === this.length) return [this, TextBuffer.empty]
    if (this.#tree) {
      return [
        TextBuffer.fromRunTree(sliceRunTree(this.#tree, 0, offset)),
        TextBuffer.fromRunTree(sliceRunTree(this.#tree, offset, this.length)),
      ]
    }
    const left = new ChunkBuilder()
    const right = new ChunkBuilder()
    for (const run of this.iterateRuns(0, offset)) left.add(run)
    for (const run of this.iterateRuns(offset, this.length)) right.add(run)
    return [TextBuffer.fromOwnedRuns(left.finish()), TextBuffer.fromOwnedRuns(right.finish())]
  }

  concat(other: TextBuffer): TextBuffer {
    if (!other.length) return this
    if (!this.length) return other
    if (this.#tree || other.#tree) {
      return TextBuffer.fromRunTree(concatRunTrees(
        this.#tree ?? buildRunTree(this.#runs), other.#tree ?? buildRunTree(other.#runs),
      ))
    }
    const builder = new ChunkBuilder()
    for (const run of this.#runs) builder.add(run)
    for (const run of other.#runs) builder.add(run)
    return TextBuffer.fromOwnedRuns(builder.finish())
  }

  apply(delta: TextDelta): TextBuffer {
    return this.applyDelta(cloneJson(delta), new MarkPool()).text
  }

  applyDelta(delta: TextDelta, pool: MarkPool, captureInverse = false, reuseUnchanged = true, collectChanges = false): AppliedTextDelta {
    assertArray(delta, '文本 Delta')
    const tree = this.#tree
    let builder = new ChunkBuilder()
    let revisedTree: RunTree | undefined
    const edits: TextEdit[] = []
    const revisedRuns: Run[] = []
    const insertedAtoms: Atom[] = []
    const deletedAtomIds: string[] = []
    const trackChanges = !!tree && collectChanges
    const inverse: DeltaPart[] | undefined = captureInverse ? [] : undefined
    let offset = 0

    const retain = (from: number, to: number) => {
      if (from === to) return
      if (!tree) {
        for (const run of this.iterateRuns(from, to)) builder.add(run)
      } else {
        this.assertBoundary(from)
        this.assertBoundary(to)
        const pending = builder.finish()
        if (pending.length) {
          revisedTree = concatRunTrees(revisedTree, buildRunTree(pending))
          builder = new ChunkBuilder()
        }
        revisedTree = concatRunTrees(revisedTree, sliceRunTree(tree, from, to))
      }
    }

    function edit(at: number, deleted: number, inserted: number) {
      const last = edits[edits.length - 1]
      if (last && last.at + last.deleted === at) {
        edits[edits.length - 1] = { at: last.at, deleted: last.deleted + deleted, inserted: last.inserted + inserted }
      } else {
        edits.push({ at, deleted, inserted })
      }
    }

    function inversePart(part: DeltaPart) {
      if (!inverse) return
      const prior = inverse[inverse.length - 1]
      if (prior && 'retain' in prior && 'retain' in part && equalJson(prior.attributes, part.attributes)) {
        inverse[inverse.length - 1] = { ...part, retain: prior.retain + part.retain }
      } else if (prior && 'delete' in prior && 'delete' in part) {
        inverse[inverse.length - 1] = { delete: prior.delete + part.delete }
      } else {
        inverse.push(part)
      }
    }

    for (const part of delta) {
      assertObject(part, 'Delta 片段')
      const actions = Number('insert' in part) + Number('delete' in part) + Number('retain' in part)
      if (actions !== 1) throw new DocumentError('invalid-data', 'Delta 片段必须且仅能有一个操作')
      if ('insert' in part) {
        const marks = updateMarks(emptyMarks, readAttributes(part.attributes), pool)
        if (typeof part.insert !== 'string') {
          assertObject(part.insert, 'Delta 内联原子')
          if ('text' in part.insert || 'marks' in part.insert) {
            throw new DocumentError('invalid-data', 'Delta 原子只能通过 attributes 指定标记')
          }
        }
        const run = normalizeRun(typeof part.insert === 'string' ? { text: part.insert, marks } : { ...part.insert, marks }, pool)
        const length = runLength(run)
        if (!length) throw new DocumentError('invalid-data', 'Delta 插入内容不能为空')
        builder.add(run)
        if (trackChanges) {
          revisedRuns.push(run)
          if (!('text' in run)) insertedAtoms.push(run)
        }
        edit(offset, 0, length)
        inversePart({ delete: length })
        continue
      }

      const end = offset + partLength('retain' in part ? part.retain : part.delete)
      if ('retain' in part) {
        const attributes = readAttributes(part.attributes)
        if (Object.keys(attributes).length === 0) {
          retain(offset, end)
          inversePart({ retain: end - offset })
        } else {
          let previousMarks: readonly Mark[] | undefined
          let revised = emptyMarks
          let reverted: DeltaAttributes | undefined
          for (const run of this.iterateRuns(offset, end)) {
            const marks = marksOf(run)
            if (marks !== previousMarks) {
              previousMarks = marks
              revised = updateMarks(marks, attributes, pool)
              reverted = inverse ? invertMarks(marks, revised, attributes) : undefined
            }
            if (equalJson(marks, revised)) builder.add(run)
            else {
              const { marks: _marks, ...contents } = run
              const changed = withMarks(contents, revised)
              builder.add(changed)
              if (trackChanges) revisedRuns.push(changed)
            }
            const retain = runLength(run)
            inversePart(reverted ? { retain, attributes: reverted } : { retain })
          }
        }
      } else {
        if ('attributes' in part) throw new DocumentError('invalid-data', 'Delta 删除不能携带标记属性')
        this.assertBoundary(end)
        if (tree && trackChanges) {
          for (const run of iterateRunTree(tree, offset, end, true)) {
            if (!('text' in run)) deletedAtomIds.push(run.atomId)
          }
        }
        edit(offset, end - offset, 0)
        if (inverse) for (const run of this.slice(offset, end)) inverse.push(insertRun(run))
      }
      offset = end
    }
    retain(offset, this.length)
    while (inverse?.length) {
      const last = inverse[inverse.length - 1]
      if (!('retain' in last) || last.attributes) break
      inverse.pop()
    }
    const pending = builder.finish()
    const result = tree ? TextBuffer.fromRunTree(concatRunTrees(revisedTree, buildRunTree(pending))) : TextBuffer.fromOwnedRuns(pending)
    return {
      text: reuseUnchanged && this.equals(result) ? this : result,
      edits: Object.freeze(edits.map((item) => Object.freeze(item))),
      inverse: inverse && Object.freeze(inverse),
      ...(trackChanges && { changes: { revisedRuns, insertedAtoms, deletedAtomIds } }),
    }
  }
}
