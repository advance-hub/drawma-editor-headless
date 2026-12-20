/** 每个已验证文本只保留一个 ID 索引，局部增删仅复制搜索路径。 */
export interface AtomIndex {
  readonly id: string
  readonly left: AtomIndex | undefined
  readonly right: AtomIndex | undefined
  readonly height: number
}

const height = (node: AtomIndex | undefined) => node?.height ?? 0

function node(id: string, left: AtomIndex | undefined, right: AtomIndex | undefined): AtomIndex {
  return { id, left, right, height: Math.max(height(left), height(right)) + 1 }
}

function balance(id: string, left: AtomIndex | undefined, right: AtomIndex | undefined): AtomIndex {
  if (left && left.height > height(right) + 1) {
    const inner = left.right
    if (inner && inner.height > height(left.left)) {
      return node(inner.id, node(left.id, left.left, inner.left), node(id, inner.right, right))
    }
    return node(left.id, left.left, node(id, left.right, right))
  }
  if (right && right.height > height(left) + 1) {
    const inner = right.left
    if (inner && inner.height > height(right.right)) {
      return node(inner.id, node(id, left, inner.left), node(right.id, inner.right, right.right))
    }
    return node(right.id, node(id, left, right.left), right.right)
  }
  return node(id, left, right)
}

export function buildAtomIndex(ids: ReadonlySet<string>): AtomIndex | undefined {
  const sorted = [...ids].sort()
  const build = (start: number, end: number): AtomIndex | undefined => {
    if (start === end) return undefined
    const middle = start + ((end - start) >>> 1)
    return node(sorted[middle], build(start, middle), build(middle + 1, end))
  }
  return build(0, sorted.length)
}

/** 返回 undefined 表示 ID 已存在，原索引仍有效。 */
export function insertAtomId(root: AtomIndex | undefined, id: string): AtomIndex | undefined {
  if (!root) return node(id, undefined, undefined)
  if (id === root.id) return undefined
  if (id < root.id) {
    const left = insertAtomId(root.left, id)
    return left && balance(root.id, left, root.right)
  }
  const right = insertAtomId(root.right, id)
  return right && balance(root.id, root.left, right)
}

export function removeAtomId(root: AtomIndex | undefined, id: string): AtomIndex | undefined {
  if (!root) return undefined
  if (id < root.id) return balance(root.id, removeAtomId(root.left, id), root.right)
  if (id > root.id) return balance(root.id, root.left, removeAtomId(root.right, id))
  if (!root.right) return root.left
  let successor = root.right
  while (successor.left) successor = successor.left
  return balance(successor.id, root.left, removeAtomId(root.right, successor.id))
}
