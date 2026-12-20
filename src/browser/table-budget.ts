import type { DocumentReader, Operation } from '../core/index.ts'

export function checkBudget(engine: DocumentReader, operations: Operation[] | number) {
  const count = typeof operations === 'number' ? operations : operations.length
  if (count > engine.limits.maxOperations) throw new Error('这次表格修改超过单次编辑上限，请缩小操作范围。')
}
