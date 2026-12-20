import { emptyJsonContainer, equalJson, measureJson, type JsonFootprint } from './json.ts'
import type { Atom, Mark, RichTextSlice, Run } from './types.ts'

export const emptyMarks: readonly Mark[] = Object.freeze([])
export const maxChunkLength = 4_096
const leafRunLimit = 32
const markTypeLimit = 16
const noMarkTypes: readonly string[] = []

export function runLength(run: Run): number {
  return 'text' in run ? run.text.length : 1
}

export function marksOf(run: Run): readonly Mark[] {
  return run.marks ?? emptyMarks
}

export function withMarks<T extends { readonly text: string } | Atom>(run: T, marks: readonly Mark[]): Readonly<T> & { readonly marks?: readonly Mark[] } {
  return Object.freeze(marks.length ? { ...run, marks } : run)
}

function sameTextFormat(left: Run, right: Run): boolean {
  return 'text' in left && 'text' in right && equalJson(marksOf(left), marksOf(right))
}

export function mergeTextRuns(left: Run, right: Run): Run | undefined {
  if ('text' in left && 'text' in right && left.text.length + right.text.length <= maxChunkLength &&
      equalJson(marksOf(left), marksOf(right))) {
    return withMarks({ text: left.text + right.text }, marksOf(left))
  }
}

export interface RunMarkSummary {
  readonly containsAtom: boolean
  readonly textMarkTypes: readonly string[] | undefined
  readonly atomMarkTypes: readonly string[] | undefined
}

type RunSummary = RunMarkSummary & {
  readonly length: number
  readonly runCount: number
  readonly height: number
  readonly first: Run
  readonly last: Run
  readonly canonical: boolean
  readonly uniformMarks: readonly Mark[] | undefined
}

type Leaf = RunSummary & { readonly runs: RichTextSlice }
type Branch = RunSummary & { readonly left: RunTree; readonly right: RunTree }
export type RunTree = Leaf | Branch

const runFootprints = new WeakMap<Run, JsonFootprint>()
const runTreeFootprints = new WeakMap<RunTree, JsonFootprint>()
const markedTextShells = new WeakMap<readonly Mark[], JsonFootprint>()
const unmarkedTextShell = measureJson({ text: '' })
const emptyStringFootprint = measureJson('')

function textRunShell(run: Run): JsonFootprint {
  const marks = marksOf(run)
  if (!marks.length) return unmarkedTextShell
  let footprint = markedTextShells.get(marks)
  if (!footprint) {
    footprint = measureJson({ text: '', marks })
    markedTextShells.set(marks, footprint)
  }
  return footprint
}

function measureRun(run: Run, cache: boolean): JsonFootprint {
  let footprint = cache ? runFootprints.get(run) : undefined
  if (footprint) return footprint
  if ('text' in run) {
    const shell = textRunShell(run)
    const text = measureJson(run.text)
    footprint = {
      ...shell,
      bytes: shell.bytes + text.bytes - emptyStringFootprint.bytes,
      utf8Bytes: shell.utf8Bytes + text.utf8Bytes - emptyStringFootprint.utf8Bytes,
    }
  } else footprint = measureJson(run)
  if (cache) runFootprints.set(run, footprint)
  return footprint
}

/** toRuns 合并相邻同格式文本，合并只去掉一份字段、标记与分隔符。 */
export function measureRuns(runs: RichTextSlice): JsonFootprint {
  const total = emptyJsonContainer()
  // 单片段缓冲区已有整体计数，单独缓存片段对常见的短段落没有额外收益。
  const cache = runs.length > 1
  let previous: Run | undefined
  for (const run of runs) {
    const footprint = measureRun(run, cache)
    const mergedShell = previous && sameTextFormat(previous, run) ? textRunShell(run) : undefined
    total.nodes += footprint.nodes - (mergedShell?.nodes ?? 0)
    total.bytes += footprint.bytes - (mergedShell?.bytes ?? 0)
    total.utf8Bytes += footprint.utf8Bytes + (mergedShell ? -mergedShell.utf8Bytes : 1)
    total.depth = Math.max(total.depth, footprint.depth + 1)
    previous = run
  }
  if (runs.length) total.utf8Bytes--
  return total
}

const arrayNodeBytes = emptyJsonContainer().bytes

export function measureRunTree(tree: RunTree): JsonFootprint {
  let footprint = runTreeFootprints.get(tree)
  if (footprint) return footprint
  if ('runs' in tree) footprint = measureRuns(tree.runs)
  else {
    const left = measureRunTree(tree.left)
    const right = measureRunTree(tree.right)
    const mergedShell = sameTextFormat(tree.left.last, tree.right.first) ? textRunShell(tree.right.first) : undefined
    // 两个非空 JSON 数组拼接时只保留一对方括号，中间新增一个逗号。
    footprint = {
      nodes: left.nodes + right.nodes - 1 - (mergedShell?.nodes ?? 0),
      bytes: left.bytes + right.bytes - arrayNodeBytes - (mergedShell?.bytes ?? 0),
      utf8Bytes: left.utf8Bytes + right.utf8Bytes - 1 - (mergedShell ? mergedShell.utf8Bytes + 1 : 0),
      depth: Math.max(left.depth, right.depth),
    }
  }
  runTreeFootprints.set(tree, footprint)
  return footprint
}

function leaf(runs: RichTextSlice): Leaf {
  let length = 0
  let containsAtom = false
  let textTypes: Set<string> | undefined = new Set()
  let atomTypes: Set<string> | undefined = new Set()
  let canonical = true
  let previous: Run | undefined
  let uniformMarks: readonly Mark[] | undefined = marksOf(runs[0])
  for (const run of runs) {
    length += runLength(run)
    const isAtom = !('text' in run)
    containsAtom ||= isAtom
    const marks = marksOf(run)
    if (uniformMarks && !equalJson(uniformMarks, marks)) uniformMarks = undefined
    if (canonical && previous && sameTextFormat(previous, run)) canonical = false
    previous = run
    const types = isAtom ? atomTypes : textTypes
    if (types) {
      for (const mark of marks) types.add(mark.type)
      if (types.size > markTypeLimit) {
        if (isAtom) atomTypes = undefined
        else textTypes = undefined
      }
    }
  }
  const array = (types: Set<string> | undefined) => types && (types.size ? [...types] : noMarkTypes)
  return {
    runs, length, height: 1, runCount: runs.length, containsAtom,
    first: runs[0], last: runs[runs.length - 1], canonical,
    uniformMarks: containsAtom ? undefined : uniformMarks,
    textMarkTypes: array(textTypes),
    atomMarkTypes: array(atomTypes),
  }
}

function mergeMarkTypes(left: readonly string[] | undefined, right: readonly string[] | undefined): readonly string[] | undefined {
  if (!left || !right) return undefined
  if (left === right || right.every(type => left.includes(type))) return left
  const combined = [...new Set([...left, ...right])]
  return combined.length <= markTypeLimit ? combined : undefined
}

function branch(left: RunTree, right: RunTree): Branch {
  return {
    left, right,
    height: Math.max(left.height, right.height) + 1,
    length: left.length + right.length,
    runCount: left.runCount + right.runCount,
    first: left.first, last: right.last,
    canonical: left.canonical && right.canonical && !sameTextFormat(left.last, right.first),
    containsAtom: left.containsAtom || right.containsAtom,
    uniformMarks: equalJson(left.uniformMarks, right.uniformMarks) ? left.uniformMarks : undefined,
    textMarkTypes: mergeMarkTypes(left.textMarkTypes, right.textMarkTypes),
    atomMarkTypes: mergeMarkTypes(left.atomMarkTypes, right.atomMarkTypes),
  }
}

export function buildRunTree(runs: RichTextSlice): RunTree | undefined {
  if (!runs.length) return undefined
  const leaves: Leaf[] = []
  let start = 0
  let length = 0
  for (let index = 0; index < runs.length; index++) {
    const size = runLength(runs[index])
    if (index - start === leafRunLimit || length + size > maxChunkLength) {
      leaves.push(leaf(runs.slice(start, index)))
      start = index
      length = 0
    }
    length += size
  }
  leaves.push(leaf(runs.slice(start)))
  const build = (from: number, to: number): RunTree => {
    if (to - from === 1) return leaves[from]
    const middle = from + ((to - from) >>> 1)
    return branch(build(from, middle), build(middle, to))
  }
  return build(0, leaves.length)
}

function balance(left: RunTree, right: RunTree): RunTree {
  if (left.height > right.height + 1 && 'left' in left) {
    if (left.right.height > left.left.height && 'left' in left.right) {
      return branch(branch(left.left, left.right.left), branch(left.right.right, right))
    }
    return branch(left.left, branch(left.right, right))
  }
  if (right.height > left.height + 1 && 'left' in right) {
    if (right.left.height > right.right.height && 'left' in right.left) {
      return branch(branch(left, right.left.left), branch(right.left.right, right.right))
    }
    return branch(branch(left, right.left), right.right)
  }
  return branch(left, right)
}

/** 拼接仅重建连接处和失衡路径；其余节点仍由历史版本共享。 */
export function joinRunTrees(left: RunTree | undefined, right: RunTree | undefined): RunTree | undefined {
  if (!left || !right) return left ?? right
  if ('runs' in left && 'runs' in right &&
      left.runCount + right.runCount <= leafRunLimit && left.length + right.length <= maxChunkLength) {
    return leaf([...left.runs, ...right.runs])
  }
  if (left.height > right.height + 1 && 'left' in left) {
    return balance(left.left, joinRunTrees(left.right, right)!)
  }
  if (right.height > left.height + 1 && 'left' in right) {
    return balance(joinRunTrees(left, right.left)!, right.right)
  }
  return branch(left, right)
}

export function runAt(tree: RunTree, offset: number): { readonly run: Run; readonly offset: number } | undefined {
  if (offset === tree.length) return undefined
  let node = tree
  while ('left' in node) {
    if (offset < node.left.length) node = node.left
    else {
      offset -= node.left.length
      node = node.right
    }
  }
  for (const run of node.runs) {
    const length = runLength(run)
    if (offset < length) return { run, offset }
    offset -= length
  }
}

/** 从光标所在叶子向左遍历，调用方提前结束时不展开剩余前缀。 */
export function* iterateTreeBefore(tree: RunTree, to: number): IterableIterator<Run> {
  if (!to) return
  const stack = [tree]
  let end = tree.length
  while (stack.length) {
    const node = stack.pop()!
    if ('left' in node) {
      stack.push(node.left)
      if (end - node.right.length < to) stack.push(node.right)
      else end -= node.right.length
      continue
    }
    for (let i = node.runs.length - 1; i >= 0; i--) {
      const run = node.runs[i]
      const start = end - runLength(run)
      if (start < to) yield end > to && 'text' in run ? withMarks({ text: run.text.slice(0, to - start) }, marksOf(run)) : run
      end = start
    }
  }
}

export function* iterateRunTree(tree: RunTree, from: number, to: number, atomsOnly = false): IterableIterator<Run> {
  if (from === to) return
  const stack = [{ node: tree, start: 0 }]
  while (stack.length) {
    const { node, start } = stack.pop()!
    if (atomsOnly && !node.containsAtom) continue
    if ('left' in node) {
      const middle = start + node.left.length
      if (to > middle) stack.push({ node: node.right, start: middle })
      if (from < middle) stack.push({ node: node.left, start })
      continue
    }
    let offset = start
    for (const run of node.runs) {
      const end = offset + runLength(run)
      if (end > from && (!atomsOnly || !('text' in run))) {
        if ('text' in run && (offset < from || end > to)) {
          yield withMarks({ text: run.text.slice(Math.max(0, from - offset), to - offset) }, marksOf(run))
        } else yield run
      }
      if (end >= to) break
      offset = end
    }
  }
}

export function sliceRunTree(tree: RunTree, from: number, to: number): RunTree | undefined {
  if (from === to) return undefined
  if (from === 0 && to === tree.length) return tree
  if ('runs' in tree) return leaf([...iterateRunTree(tree, from, to)])
  const middle = tree.left.length
  if (to <= middle) return sliceRunTree(tree.left, from, to)
  if (from >= middle) return sliceRunTree(tree.right, from - middle, to - middle)
  return joinRunTrees(sliceRunTree(tree.left, from, middle), sliceRunTree(tree.right, 0, to - middle))
}

/** 接缝处的同格式短块在有限范围内合并，避免反复替换留下持久的小碎片。 */
export function concatRunTrees(left: RunTree | undefined, right: RunTree | undefined): RunTree | undefined {
  if (!left || !right) return left ?? right
  const tail = left.last
  const head = right.first
  const merged = mergeTextRuns(tail, head)
  if (!merged) return joinRunTrees(left, right)
  return joinRunTrees(
    joinRunTrees(sliceRunTree(left, 0, left.length - runLength(tail)), leaf([merged])),
    sliceRunTree(right, runLength(head), right.length),
  )
}

export function flattenRunTree(tree: RunTree): RichTextSlice {
  const stack = [tree]
  const runs: Run[] = []
  while (stack.length) {
    const node = stack.pop()!
    if ('runs' in node) runs.push(...node.runs)
    else stack.push(node.right, node.left)
  }
  return Object.freeze(runs)
}

type Piece = RunTree | Run

function isTree(piece: Piece): piece is RunTree {
  return 'runCount' in piece
}

function expand(stack: Piece[], tree: RunTree): void {
  stack.pop()
  if ('left' in tree) stack.push(tree.right, tree.left)
  else for (let index = tree.runs.length - 1; index >= 0; index--) stack.push(tree.runs[index])
}

/** 对齐后跳过共享子树。邻接片段的切点可以不同，逐字比较仍保持交换格式的等值语义。 */
export function equalRunTrees(left: RunTree, right: RunTree): boolean {
  const leftStack: Piece[] = [left]
  const rightStack: Piece[] = [right]
  let leftOffset = 0
  let rightOffset = 0
  while (leftStack.length && rightStack.length) {
    const a = leftStack[leftStack.length - 1]
    const b = rightStack[rightStack.length - 1]
    if (a === b && leftOffset === rightOffset) {
      leftStack.pop()
      rightStack.pop()
      leftOffset = rightOffset = 0
    } else if (isTree(a)) {
      if (isTree(b) && b.length > a.length) expand(rightStack, b)
      else expand(leftStack, a)
    } else if (isTree(b)) {
      expand(rightStack, b)
    } else if ('text' in a && 'text' in b) {
      if (!equalJson(marksOf(a), marksOf(b))) return false
      const consumed = Math.min(a.text.length - leftOffset, b.text.length - rightOffset)
      if (a.text.slice(leftOffset, leftOffset + consumed) !== b.text.slice(rightOffset, rightOffset + consumed)) return false
      leftOffset += consumed
      rightOffset += consumed
      if (leftOffset === a.text.length) {
        leftStack.pop()
        leftOffset = 0
      }
      if (rightOffset === b.text.length) {
        rightStack.pop()
        rightOffset = 0
      }
    } else {
      if (!equalJson(a, b)) return false
      leftStack.pop()
      rightStack.pop()
    }
  }
  return !leftStack.length && !rightStack.length
}
