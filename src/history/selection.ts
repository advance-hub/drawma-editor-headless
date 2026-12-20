import type { DocumentReader, Point } from '../core/index.ts'

export interface HistorySelection {
  readonly anchor: Point
  readonly focus: Point
  /** 快捷转换后的光标退出本次行内样式，仅用于本机续写。 */
  readonly exitMark?: 'bold' | 'italic' | 'strike' | 'code'
}

function isValid(reader: DocumentReader, point: Point): boolean {
  const text = reader.getText(point.blockId, point.slot)
  if (!text || (point.assoc !== 1 && point.assoc !== -1)) return false
  try { text.assertBoundary(point.offset); return true }
  catch { return false }
}

export function captureHistorySelection(reader: DocumentReader, selection?: HistorySelection): HistorySelection | undefined {
  if (!selection || !isValid(reader, selection.anchor) || !isValid(reader, selection.focus)) return undefined
  return freezeSelection(selection.anchor, selection.focus, selection.exitMark)
}

export function freezeSelection(anchor: Point, focus: Point, exitMark?: HistorySelection['exitMark']): HistorySelection {
  return Object.freeze({ anchor: Object.freeze({ ...anchor }), focus: Object.freeze({ ...focus }), ...(exitMark && { exitMark }) })
}
