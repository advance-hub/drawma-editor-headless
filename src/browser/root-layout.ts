import type { DocumentReader, Operation } from '../core/index.ts'
import type { LayoutEntry, LayoutIndex } from './layout-index.ts'

export type LayoutResetReason = 'initialize' | 'projection-recovery' | 'missing-structure-changes' | 'too-many-structure-changes' | 'missing-anchor' | 'size-mismatch'

/** 对有限的根顺序变化增量更新，返回需重建布局的原因。 */
export function patchRootLayout(
  reader: DocumentReader, layout: LayoutIndex, operations: readonly Operation[], entry: (id: string) => LayoutEntry,
): LayoutResetReason | undefined {
  return patchChildLayout(reader, reader.rootId, layout, operations, entry)
}

export function patchChildLayout(
  reader: DocumentReader, parent: string, layout: LayoutIndex, operations: readonly Operation[], entry: (id: string) => LayoutEntry,
): LayoutResetReason | undefined {
  const changed = new Set<string>()
  for (const operation of operations) {
    switch (operation.kind) {
      case 'block.insert': changed.add(operation.record.id); break
      case 'block.restore': changed.add(operation.rootId); break
      case 'block.split': changed.add(operation.newId); break
      case 'block.merge': changed.add(operation.rightId); break
      case 'block.move':
      case 'block.delete': changed.add(operation.id); break
    }
  }
  if (!changed.size) return 'missing-structure-changes'
  if (changed.size > 64) return 'too-many-structure-changes'

  const placements: Array<{ id: string; rank: number }> = []
  for (const id of changed) {
    const rank = reader.getChildRank(parent, id)
    if (rank === undefined) layout.remove(id)
    else placements.push({ id, rank })
  }
  // 从右至左插入以保证锚点已有布局位置，也保留未变的测量值。
  placements.sort((left, right) => right.rank - left.rank)
  for (const { id, rank } of placements) {
    const anchor = reader.getChildAt(parent, rank + 1) ?? null
    if (anchor !== null && !layout.position(anchor)) return 'missing-anchor'
    if (layout.position(id)) layout.moveBefore(id, anchor)
    else layout.insertBefore(entry(id), anchor)
  }
  if (layout.size !== reader.getChildCount(parent)) return 'size-mismatch'
}
